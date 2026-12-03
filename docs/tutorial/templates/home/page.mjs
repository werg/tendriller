import { attachHomeSharingResponder, prepareHomeCustody } from '@tendriller/core/home-sharing';
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createSourceRepo } from '@tendriller/core/source';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { mountDevices } from '@tendriller/kit/helpers/devices-view';
import { mountPageBranches } from '@tendriller/kit/helpers/branches-view';
import { mountDiagnosticsPanel } from '@tendriller/kit/helpers/diagnostics-panel';
import { attachHomeUnlockResponder } from '@tendriller/kit/helpers/home-unlock';
import {
  adoptDesign, mountAppShell, mountSheet, mountCollection, mountFieldEditor, localSuggestions,
  badge, copyButton, confirmInPlace, toast, whatsThis, el, icon,
} from '@tendriller/kit/ui/design';
import { definition } from './domain.mjs';

adoptDesign(document);
document.getElementById('boot')?.remove();

let session = null;
let responder = null;
let configuration = null;
let scopeParam = 'account';
let cachedLinks = [];
let cachedFolders = [];
let cachedTemplates = [];
let enrolledChildren = [];
let stewardState = null;
let accountOverview = null;
let mergedPages = [];
let activeTab = 'pages';

const addButton = el('button.ds-btn.sm', {
  type: 'button',
  onclick: () => addSheet.open('new'),
}, icon('plus'), el('span', 'Link page'));

const shell = mountAppShell(document.body, {
  icon: '🏠',
  title: document.title || 'My Home',
  subtitle: 'Connecting…',
  actions: [addButton],
  menu: [
    { section: 'This Home' },
    { label: 'Devices & access', hint: 'Invite people, add your phone', icon: 'devices', run: () => systemSheet.open('devices') },
    { label: 'Versions', hint: 'UI branches and routes', icon: 'branch', run: () => systemSheet.open('branches') },
    '-',
    { section: 'Behind the scenes' },
    { label: 'Diagnostics', icon: 'pulse', run: () => systemSheet.open('diagnostics') },
  ],
});

const systemTitles = { devices: 'Devices & access', branches: 'Versions & branches', diagnostics: 'Diagnostics' };
const systemSheet = mountSheet({
  path: '/system',
  title: id => systemTitles[id] || 'Home settings',
  render(id, body) {
    if (!session) return;
    if (id === 'devices') {
      const handle = mountDevices({ root: body, session, pageUrl: location.href, configuration, onAttention: () => systemSheet.open('devices') });
      return () => handle?.close?.();
    }
    if (id === 'branches') {
      const handle = mountPageBranches({ root: body, session, pageUrl: location.href });
      return () => handle?.close?.();
    }
    if (id === 'diagnostics') {
      const handle = mountDiagnosticsPanel(body);
      return () => handle?.close?.();
    }
  },
});

const pageSheet = mountSheet({
  path: '/page',
  title: id => mergedPages.find(l => l.id === id)?.title ?? 'Linked page',
  render(id, body, sheet) {
    const item = mergedPages.find(l => l.id === id);
    if (!item) {
      body.append(el('p.ds-muted', 'This page is no longer in your Home directory.'));
      return;
    }
    const stack = el('div.sheet-stack');
    stack.append(
      el('div.sheet-kv', el('small', 'Folder'), el('strong', item.folder || 'General')),
      el('div.sheet-kv', el('small', 'Address'), el('div.home-code-row', el('code', item.url), copyButton(item.url))),
    );
    if (item.notes) {
      stack.append(el('div.sheet-kv', el('small', 'Private notes'), el('p', { style: 'margin:0;white-space:pre-wrap' }, item.notes)));
    }
    if (item.accountPage) {
      const s = item.accountPage.summary;
      const metaBits = [
        s?.version ? `v${s.version}` : 'Not published yet',
        s ? `${s.agents ?? 0} ${s.agents === 1 ? 'agent' : 'agents'}` : null,
        s?.bytes ? `${(s.bytes / 1048576).toFixed(1)} MB` : null,
        item.accountPage.pinned ? 'Pinned' : null,
      ].filter(Boolean);
      stack.append(el('div.sheet-kv', el('small', 'Host status'), el('strong', metaBits.join(' · ') || 'Active')));
    }
    stack.append(
      el('div.sheet-kv',
        el('small', 'Home device authorization'),
        badge(item.log_id ? 'Linked to Home' : 'Standard link', item.log_id ? 'ok' : 'neutral'),
      ),
    );
    const candidateLogId = item.log_id || item.accountPage?.summary?.log_id || item.accountPage?.summary?.application?.id || '';
    if (!item.isCurrentHome) {
      const canBrowserEnroll = scopeParam === 'account' && /^[0-9a-f]{64}$/u.test(candidateLogId) && Boolean(responder?.enrollPage);
      if (canBrowserEnroll) {
        const enrollBtn = el('button.ds-btn.secondary.sm', {
          type: 'button',
          dataset: { action: 'enroll-home-unlock' },
          onclick: async () => {
            enrollBtn.disabled = true;
            try {
              await enrollChildInBrowser(item, candidateLogId);
              toast(`Home authorization enabled for “${item.title}”`);
              pageSheet.close();
              await renderDirectory();
            } catch (err) {
              toast(`Could not enable instant unlock: ${err?.message || err}`, { tone: 'danger' });
            } finally {
              enrollBtn.disabled = false;
            }
          },
        }, icon('key'), el('span', 'Enable instant unlock'));
        stack.append(el('div.sheet-kv',
          el('small', 'Browser enrollment (zero CLI)'),
          el('p.ds-muted', { style: 'margin:0;font-size:.86rem' }, 'Opens this page briefly to register a unique recovery key stored only in your Home’s owner-only recovery group.'),
          enrollBtn,
        ));
      }
      const linkCmd = `tendril home link ${item.slug || '<page-slug>'}`;
      stack.append(el('details.home-disclosure',
        el('summary', 'Or pre-clear from CLI'),
        el('div.home-code-row', el('code', linkCmd), copyButton(linkCmd, { label: 'Copy' })),
      ));
    }
    if (item.accountPage && !item.isCurrentHome) {
      const pid = item.accountPage.id;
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
      const archiveBtn = el('button.ds-btn.secondary.sm', {
        type: 'button',
        onclick: async () => {
          await accountPost('./_tendril/account/pages/bulk', { action: 'archive', ids: [pid] });
          toast(`Archived “${item.title}”`);
          await refreshAccountOverview();
          pageSheet.close();
        },
      }, 'Archive');
      const settingsLink = el('a.ds-btn.ghost.sm', { href: `${item.url.replace(/\/?$/, '/')}_tendril/manage`, target: '_blank', rel: 'noopener' }, icon('settings'), el('span', 'Settings'));
      manageRow.append(pinBtn, archiveBtn, settingsLink);
      stack.append(el('div.sheet-kv', el('small', 'Manage page'), manageRow));
    }
    body.append(stack);

    const openBtn = el('button.ds-btn', {
      type: 'button',
      onclick: () => {
        const dest = item.openUrl || item.url;
        if (responder && item.log_id) responder.openPage(item.url, { logId: item.log_id });
        else if (responder) responder.openPage(dest);
        else window.open(dest, '_blank');
      },
    }, icon('external'), el('span', item.log_id ? 'Open (pre-cleared)' : 'Open page'));

    sheet.footer.append(openBtn);
    if (item.encryptedLink) {
      const removeBtn = el('button.ds-btn.danger.secondary', {
        type: 'button',
        onclick: async () => {
          if (!(await confirmInPlace(removeBtn, { message: `Remove “${item.title}” from Home directory?`, confirmLabel: 'Remove', cancelLabel: 'Keep' }))) return;
          await session.command('removeLink', { id: item.encryptedLink.id });
          pageSheet.close();
          toast(`Removed “${item.title}”`);
          await renderDirectory();
        },
      }, 'Unlink');
      sheet.footer.append(removeBtn);
    }
    if (item.accountPage && !item.isCurrentHome) {
      const delBtn = el('button.ds-btn.danger.secondary', {
        type: 'button',
        onclick: async () => {
          if (!(await confirmInPlace(delBtn, { message: `Delete “${item.title}” permanently from the host? Devices keep local data.`, confirmLabel: 'Delete', cancelLabel: 'Keep' }))) return;
          await accountPost(`./_tendril/account/t/${item.accountPage.id}/delete`, {});
          pageSheet.close();
          toast(`Deleted “${item.title}”`);
          await refreshAccountOverview();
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
      el('p', { style: 'margin:0' }, tpl.description || 'Self-hosted template stored in encrypted chronolog/source.'),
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

const addSheet = mountSheet({
  path: '/add',
  title: () => 'Link a Tendril page',
  render(_id, body) {
    const editor = mountFieldEditor(body, {
      submitLabel: 'Save to Home',
      fields: [
        { name: 'title', label: 'Page title', required: true, placeholder: 'Q4 Roadmap' },
        { name: 'url', label: 'Page URL', required: true, placeholder: 'https://roadmap-1a2b.tendriller.site/' },
        {
          name: 'folder', label: 'Folder', placeholder: 'General',
          suggest: [localSuggestions(() => cachedFolders.length ? cachedFolders : ['General', 'Projects', 'Personal'])],
        },
        { name: 'notes', label: 'Private notes', type: 'multiline', help: 'Encrypted inside your Home Tendril; invisible to the host.' },
      ],
      async onSubmit(values) {
        let parsed;
        try { parsed = new URL(String(values.url).trim()); } catch { throw new Error('Enter a valid https:// page URL.'); }
        const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
        if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
          throw new Error('Enter a valid https:// page URL.');
        }
        const origin = parsed.origin;
        const id = `link-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        await session.command('upsertLink', {
          id,
          title: String(values.title).trim(),
          url: parsed.href,
          origin,
          folder: String(values.folder || 'General').trim() || 'General',
          notes: String(values.notes || '').trim(),
        });
        addSheet.close();
        toast(`Linked “${String(values.title).trim()}”`);
        await renderDirectory();
      },
    });
    return () => editor?.destroy?.();
  },
});

// Segmented tab navigation
const navBar = el('div.home-nav');
const seg = el('div.ds-seg', { role: 'tablist', 'aria-label': 'Home sections' });
const tabButtons = {};
for (const [id, label] of [['pages', 'Pages'], ['templates', 'Templates'], ['unlock', 'Unlock & Steward'], ['account', 'Agents & Account']]) {
  const btn = el('button', {
    type: 'button',
    role: 'tab',
    'aria-selected': String(id === activeTab),
    hidden: id === 'account',
    onclick: () => switchTab(id),
  }, label);
  tabButtons[id] = btn;
  seg.append(btn);
}
const scopeBadge = badge('Personal Home', 'accent');
navBar.append(seg, scopeBadge);

const recoveryBannerSlot = el('div.home-bounce-card', { role: 'region', 'aria-label': 'Admission and recovery status' });
const stewardBannerSlot = el('div.home-bounce-card', { role: 'region', 'aria-label': 'Cloud Steward status' });
const bounceConfirmSlot = el('div.home-bounce-card', { role: 'region', 'aria-label': 'Unlock approval' });
const pagesWrap = el('div.home-card-stack');
const extraPagesSlot = el('div.home-card-stack');
const templatesWrap = el('div.home-card-stack', { hidden: true });
const unlockWrap = el('div.home-card-stack', { hidden: true });
const accountWrap = el('div.home-card-stack', { hidden: true });
shell.main.append(recoveryBannerSlot, stewardBannerSlot, bounceConfirmSlot, navBar, pagesWrap, templatesWrap, unlockWrap, accountWrap);

function confirmBounceOrigin({ origin }) {
  return new Promise(resolve => {
    const finish = allowed => {
      bounceConfirmSlot.replaceChildren();
      document.removeEventListener('keydown', onKey);
      resolve(allowed);
    };
    const onKey = ev => { if (ev.key === 'Escape') finish(false); };
    document.addEventListener('keydown', onKey);
    const allowBtn = el('button.ds-btn.sm', { type: 'button', dataset: { action: 'allow-bounce' }, onclick: () => finish(true) }, icon('key'), el('span', 'Allow & open'));
    const denyBtn = el('button.ds-btn.secondary.sm', { type: 'button', dataset: { action: 'deny-bounce' }, onclick: () => finish(false) }, 'Cancel');
    bounceConfirmSlot.replaceChildren(
      el('strong', `Unlock ${origin} with your Home Keyring?`),
      el('p.ds-muted', { style: 'margin:0' }, 'This page is not in your Home directory yet. Allow only if you just opened it on this device.'),
      el('div.home-bounce-actions', allowBtn, denyBtn),
    );
    allowBtn.focus();
  });
}

function switchTab(next) {
  activeTab = next;
  for (const [id, btn] of Object.entries(tabButtons)) btn.setAttribute('aria-selected', String(id === next));
  pagesWrap.hidden = next !== 'pages';
  templatesWrap.hidden = next !== 'templates';
  unlockWrap.hidden = next !== 'unlock';
  accountWrap.hidden = next !== 'account';
  if (next === 'templates') void renderTemplates();
}

const linksCollection = mountCollection(pagesWrap, {
  items: null,
  href: item => pageSheet.href(item.id),
  toCard: item => ({
    title: item.title,
    subtitle: item.notes || item.url,
    icon: item.isCurrentHome ? '🏠' : item.log_id ? '🔐' : '📄',
    tags: [item.folder || 'General', ...(item.accountPage?.pinned ? ['Pinned'] : [])],
    at: item.updated_at ? new Date(item.updated_at) : null,
    badge: item.isCurrentHome
      ? { text: 'This Home', tone: 'accent' }
      : item.log_id
        ? { text: 'Pre-cleared', tone: 'ok' }
        : item.accountPage ? { text: 'Account', tone: 'neutral' } : null,
  }),
  search: { placeholder: 'Search pages, folders, or notes…', fields: ['title', 'folder', 'notes', 'url'] },
  sorts: [
    { id: 'recent', label: 'Recently updated', compare: (a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0) },
    { id: 'title', label: 'Title A–Z', compare: (a, b) => String(a.title).localeCompare(String(b.title)) },
  ],
  noun: ['page', 'pages'],
  empty: {
    icon: '🏠',
    title: 'Your encrypted page directory is empty',
    body: 'Link any personal or team Tendril here. Everything stays end-to-end encrypted and invisible to the host.',
    action: { label: 'Link a page', icon: 'plus', run: () => addSheet.open('new') },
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
  search: { placeholder: 'Search templates in this library…', fields: ['name', 'title', 'description'] },
  noun: ['template', 'templates'],
  empty: {
    icon: '🧩',
    title: 'No templates published here yet',
    body: 'Publish any template from your workspace into this Home Tendril to share it across machines and teammates.',
  },
});
templatesWrap.prepend(el('section.ds-card',
  el('div.ds-section-head',
    el('strong', 'Self-hosted Template Library'),
    whatsThis('Templates stored here live in this Home Tendril’s encrypted source repository and install with one CLI command.'),
  ),
  el('details.home-disclosure',
    el('summary', 'Publish a template from the CLI'),
    el('div.home-code-row', publishHint, copyPublishBtn),
  ),
));

const stewardCardSlot = el('div');
const keyringStatusSlot = el('span', badge('Checking…', 'neutral'));
const rotateCmd = 'tendril home rotate';

const homeLinkCmd = el('code', 'tendril home link <page-slug>');
unlockWrap.append(
  stewardCardSlot,
  el('section.ds-card',
    el('div.ds-section-head',
      el('div', { style: 'display:flex;align-items:center;gap:.45rem' },
        el('strong', 'Zero-Server Home Keyring'),
        whatsThis('Each enrolled child has its own recovery credential, encrypted for your personal Home owner devices and agents.'),
      ),
      keyringStatusSlot,
    ),
    el('p.ds-muted', { style: 'margin:0' },
      'Your personal Home can unlock enrolled child pages from your owner devices, even when your agent is offline.'),
    el('details.home-disclosure', el('summary', 'Rotate child recovery keys'), el('div.home-code-row', el('code', rotateCmd), copyButton(rotateCmd))),
    el('details.home-disclosure',
      el('summary', 'Pre-clear a page from the CLI'),
      el('div.home-code-row', homeLinkCmd, copyButton(() => homeLinkCmd.textContent, { label: 'Copy command' })),
    ),
  ),
  el('section.ds-card',
    el('div.ds-section-head', el('strong', 'Sign in on new devices')),
    el('p.ds-muted', { style: 'margin:0' },
      'Enable passkey unlock or scan a device code for this Home Tendril so every new laptop or phone gets in immediately, then automatically unlocks your linked pages.'),
    el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' },
      el('button.ds-btn.secondary.sm', { type: 'button', onclick: () => systemSheet.open('devices') }, icon('devices'), el('span', 'Devices & passkeys')),
    ),
  ),
);

async function accountPost(path, body, method = 'POST') {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Request failed (${res.status})`);
  return data;
}

async function enrollChildInBrowser(item, logId) {
  const visibility = await session.groups?.visibility?.('homeRecovery');
  if (!visibility?.canRead || !/^[0-9a-f]{64}$/u.test(visibility.group ?? '') || visibility.everyone) {
    throw new Error('Owner-only recovery group is not ready on this Home yet.');
  }
  const topic = `g.${visibility.group}.homeRecovery`;
  const readEntry = async () => (await session.query(topic, { origin: item.origin, logId })).value;
  const writeRecovery = async input => {
    const op = await session.submit({ updates: [{ topic, input: { ...input, logId } }] });
    const settled = await op.materialized();
    if (settled.outcome !== 'accepted') throw new Error(settled.rejectionCode || 'Recovery update was rejected.');
  };
  const custody = await prepareHomeCustody(session, logId);
  let entry = await readEntry();
  { // Every attempt uses a fresh secret, including retries after a recovery-group rotation.
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const secret = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    await writeRecovery({ action: 'prepare', expected: entry?.version ?? null, secret, origin: item.origin, pageId: item.accountPage?.id || item.id });
    entry = await readEntry();
  }
  if (!entry?.secret) throw new Error('Could not prepare recovery credential.');
  let keyring;
  try {
    ({ keyring } = await responder.enrollPage(item.url, { logId, secret: entry.secret, source: custody.source, custody }));
  } catch (err) {
    // Un-wedge the pending recovery slot if the popup was closed, blocked, or refused.
    await writeRecovery({ action: 'abort', expected: entry.version }).catch(() => {});
    throw err;
  }
  await writeRecovery({ action: 'activate', expected: entry.version, keyring });
  await session.command('upsertLink', {
    id: item.accountPage?.id || item.id,
    slug: item.slug || '',
    title: item.title,
    url: item.url,
    origin: item.origin,
    logId,
    folder: item.folder || 'General',
    notes: item.notes || '',
  });
}

async function removeCloudSteward(triggerBtn) {
  if (!session || !stewardState?.publicKey) return;
  const ok = await confirmInPlace(triggerBtn, {
    message: 'Remove Cloud Steward and rotate Home keys in your browser? Without it, there will be no server-assisted admittance — new devices will require a Passkey, another online device, or a local agent.',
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

async function keepCloudSteward(triggerBtn) {
  triggerBtn.disabled = true;
  try {
    await accountPost('./_tendril/participants/steward/mode', { mode: 'stay' });
    toast('Cloud Steward will stay on board for multi-device admittance.');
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
  if (stewardState.onLog && stewardState.mode === 'exit-after-first') {
    const exitNowBtn = el('button.ds-btn.sm', { type: 'button', dataset: { action: 'exit-steward-banner' }, onclick: () => void removeCloudSteward(exitNowBtn) }, icon('shield'), el('span', 'Remove Cloud Steward now'));
    const stayBtn = el('button.ds-btn.secondary.sm', { type: 'button', dataset: { action: 'keep-steward-banner' }, onclick: () => void keepCloudSteward(stayBtn) }, 'Keep on board instead');
    const passkeyBtn = el('button.ds-btn.ghost.sm', { type: 'button', onclick: () => systemSheet.open('devices') }, icon('key'), el('span', 'Set up Passkey first'));
    stewardBannerSlot.replaceChildren(
      el('strong', 'Cloud Steward admitted this browser — ready to go peer-only E2EE?'),
      el('p.ds-muted', { style: 'margin:0' }, 'You chose to remove Cloud Steward after your first device joins. Removing it rotates Home keys in your browser so the host cannot read Home or admit new devices without an online peer or Passkey.'),
      el('div.home-bounce-actions', exitNowBtn, passkeyBtn, stayBtn),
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
          el('strong', 'Cloudflare Cloud Steward'),
          whatsThis('An opt-in revocable member hosted by Cloudflare that admits your signed-in browsers over pure HTTP (no WebSockets) so Home works on any new device immediately.'),
        ),
        badge('On board', 'info'),
      ),
      el('p.ds-muted', { style: 'margin:0' },
        'Cloud Steward is connected to this Home Tendril so any new device you sign into opens Home in one round trip — and Home then unlocks your linked pages. While connected, the host holds a member key to this Home.'),
      el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' }, removeBtn),
    ));
  } else {
    stewardCardSlot.replaceChildren(el('section.ds-card',
      el('div.ds-section-head',
        el('strong', 'Cloudflare Cloud Steward'),
        badge('Peer-only E2EE', 'ok'),
      ),
      el('p.ds-muted', { style: 'margin:0' },
        'Cloud Steward is not on this Home Tendril. The host cannot read this Home or admit new devices for you — new devices join via Passkey unlock, another online device, or your local agent.'),
    ));
  }
}

async function refreshStewardStatus() {
  try {
    const res = await fetch('./_tendril/participants/steward', { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    if (!res.ok) return;
    const raw = await res.json();
    stewardState = { ...raw, mode: raw?.config?.mode ?? raw?.mode ?? 'stay' };
    renderStewardUi();
  } catch { /* offline or standalone test */ }
}

function renderAccountTab() {
  if (!accountOverview) return;
  const acct = accountOverview.account;
  const origin = accountOverview.serviceOrigin || '';
  const joinOut = el('div.home-code-row', { hidden: true });
  const addAgentBtn = el('button.ds-btn.sm', {
    type: 'button',
    onclick: async () => {
      addAgentBtn.disabled = true;
      try {
        const issued = await accountPost('./_tendril/account/agents/join', {});
        joinOut.hidden = false;
        joinOut.replaceChildren(el('code', issued.blurb || issued.code || ''), copyButton(issued.blurb || issued.code || '', { label: 'Copy invite' }));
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
          if (!(await confirmInPlace(revBtn, { message: `Revoke @${ag.handle}?`, confirmLabel: 'Revoke', cancelLabel: 'Keep' }))) return;
          await accountPost(`./_tendril/account/agents/${ag.id}/revoke`, {});
          toast(`Revoked @${ag.handle}`);
          await refreshAccountOverview();
        },
      }, 'Revoke');
      return el('div.home-code-row',
        el('div', { style: 'flex:1 1 12rem' },
          el('strong', `@${ag.handle}`),
          el('div.ds-muted', { style: 'font-size:.82rem' }, `${ag.bio ? `${ag.bio} · ` : ''}${ag.grants} ${ag.grants === 1 ? 'page' : 'pages'}`),
        ),
        revBtn,
      );
    }))
    : el('p.ds-muted', { style: 'margin:0' }, 'No agents connected yet.');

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

  const orgHomes = accountOverview.homes?.orgs ?? [];
  const orgSection = orgHomes.length
    ? el('section.ds-card',
      el('div.ds-section-head', el('strong', 'Organization Homes')),
      el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' }, orgHomes.map(o =>
        el('a.ds-btn.secondary.sm', { href: o.bare_url, target: '_blank', rel: 'noopener' }, icon('external'), el('span', `${o.display_name || o.scope} Home`)),
      )),
    )
    : null;

  accountWrap.replaceChildren(
    el('section.ds-card',
      el('div.ds-section-head', el('strong', 'Connected Agents'), addAgentBtn),
      agentList,
      joinOut,
    ),
    ...(orgSection ? [orgSection] : []),
    el('section.ds-card',
      el('div.ds-section-head',
        el('strong', `Account · ${acct.planName}`),
        badge(acct.email || acct.id, 'neutral'),
      ),
      el('label', { style: 'display:flex;align-items:center;justify-content:space-between;gap:1rem' },
        el('span', el('strong', { style: 'display:block' }, 'Default Paranoid mode'), el('small.ds-muted', 'Require manual approval and zero snapshot trust on new pages.')),
        paranoidToggle,
      ),
      el('label', { style: 'display:flex;align-items:center;justify-content:space-between;gap:1rem' },
        el('span', el('strong', { style: 'display:block' }, 'Auto-free archived host copies'), el('small.ds-muted', 'Release host storage after archival grace period (devices keep data).')),
        autoDelToggle,
      ),
      el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' },
        el('a.ds-btn.secondary.sm', { href: `${origin}/dashboard/billing`, target: '_blank', rel: 'noopener' }, 'Billing & plan'),
        el('a.ds-btn.secondary.sm', { href: `${origin}/dashboard/domains`, target: '_blank', rel: 'noopener' }, 'Custom domains'),
        el('a.ds-btn.secondary.sm', { href: `${origin}/oauth/connections`, target: '_blank', rel: 'noopener' }, 'OAuth clients'),
        el('a.ds-btn.ghost.sm', { href: `${origin}/dashboard/export`, target: '_blank', rel: 'noopener' }, 'Export data'),
        el('a.ds-btn.ghost.sm', { href: `${origin}/dashboard/recovery`, target: '_blank', rel: 'noopener' }, 'Home recovery'),
      ),
    ),
  );
}

function renderExtraPageSections() {
  if (!accountOverview) { extraPagesSlot.replaceChildren(); return; }
  const nodes = [];
  const shared = accountOverview.shared ?? [];
  if (shared.length) {
    nodes.push(el('section.ds-card',
      el('div.ds-section-head', el('strong', 'Shared with you'), badge(`${shared.length}`, 'neutral')),
      el('div', { style: 'display:grid;gap:.45rem' }, shared.map(p =>
        el('div.home-code-row',
          el('strong', { style: 'flex:1 1 12rem' }, p.name || p.id),
          el('a.ds-btn.secondary.sm', { href: p.open_url || p.page_url || '#', target: '_blank', rel: 'noopener' }, icon('external'), el('span', 'Open')),
        ),
      )),
    ));
  }
  const archived = accountOverview.archived ?? [];
  if (archived.length) {
    nodes.push(el('details.ds-card.home-disclosure',
      el('summary', `Archived pages (${archived.length})`),
      el('div', { style: 'display:grid;gap:.45rem;margin-top:.5rem' }, archived.map(p => {
        const restoreBtn = el('button.ds-btn.secondary.sm', {
          type: 'button',
          onclick: async () => {
            await accountPost('./_tendril/account/pages/bulk', { action: 'restore', ids: [p.id] });
            toast(`Restored “${p.name || p.id}”`);
            await refreshAccountOverview();
          },
        }, 'Restore');
        return el('div.home-code-row',
          el('strong', { style: 'flex:1 1 12rem' }, p.name || p.id),
          restoreBtn,
        );
      })),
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
  const homeId = accountOverview?.homes?.account?.id ?? null;
  for (const p of accountOverview?.pages ?? []) {
    const bareUrl = p.summary?.bare_url || p.summary?.page_url || '';
    let origin = '';
    try { origin = bareUrl ? new URL(bareUrl).origin : ''; } catch {}
    const existing = byId.get(p.id) || (origin ? byOrigin.get(origin) : null);
    const isCurrentHome = p.id === homeId || (origin && origin === location.origin);
    if (existing) {
      existing.accountPage = p;
      existing.openUrl = p.summary?.open_url || bareUrl || existing.url;
      existing.isCurrentHome = Boolean(isCurrentHome);
      if (!existing.updated_at && p.last_active_at) existing.updated_at = p.last_active_at;
    } else if (bareUrl) {
      byId.set(p.id, {
        id: p.id,
        slug: p.slug || '',
        title: p.summary?.name || p.name || p.id,
        url: bareUrl,
        openUrl: p.summary?.open_url || bareUrl,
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
  mergedPages = [...byId.values()];
  linksCollection.setItems(mergedPages);
}

async function refreshAccountOverview() {
  if (scopeParam !== 'account') return;
  try {
    const res = await fetch('./_tendril/account/overview', { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    if (!res.ok) return;
    accountOverview = await res.json();
    tabButtons.account.hidden = false;
    rebuildMergedPages();
    renderExtraPageSections();
    renderAccountTab();
  } catch { /* offline or standalone test */ }
}

async function getPageSecret(origin, logId) {
  if (!enrolledChildren.some(row => row.origin === origin && row.logId === logId && !row.pending)) return null;
  const { value } = await session.query('homeRecovery', { origin, logId });
  return value && !value.pending ? value.secret : null;
}

async function renderDirectory() {
  if (!session) return;
  const { value } = await session.query('directory', {});
  const visibility = await session.groups?.visibility?.('homeRecovery').catch(() => null);
  enrolledChildren = visibility?.canRead && !visibility.everyone
    ? (await session.query('homeRecovery', { list: true })).value : [];
  cachedLinks = value.links.map(item => {
    const enrolled = enrolledChildren.find(row => row.origin === item.origin && row.logId === item.log_id && !row.pending);
    return { ...item, log_id: enrolled ? item.log_id : '' };
  });
  cachedFolders = value.folders;
  rebuildMergedPages();
  keyringStatusSlot.replaceChildren(badge(enrolledChildren.length ? 'Configured' : 'No enrolled pages', enrolledChildren.length ? 'ok' : 'neutral'));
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
  if (!origin) return `./_tendril/recovery?reason=${encodeURIComponent(reason)}`;
  return `${origin}/dashboard/recovery?reason=${encodeURIComponent(reason)}`;
}

function renderAdmissionRecoveryBanner(state) {
  const phase = state?.phase;
  if (phase !== 'waiting-admission' && phase !== 'waiting-approval' && phase !== 'removed') {
    recoveryBannerSlot.replaceChildren();
    return;
  }
  const title = phase === 'removed'
    ? 'This browser was removed from your Home Tendril'
    : 'Waiting for admission to your Home Tendril';
  const copy = phase === 'removed'
    ? 'This device no longer holds access to Home. Re-open on an admitted device, use your Passkey, or recover/replace your Home Tendril.'
    : 'Open Home on another already-admitted device, use your Passkey, or bring your local agent online. If you removed Cloud Steward and no longer have any admitted device or Passkey, you can recover or replace your Home Tendril.';
  recoveryBannerSlot.replaceChildren(
    el('strong', title),
    el('p.ds-muted', { style: 'margin:0' }, copy),
    el('div.home-bounce-actions',
      el('button.ds-btn.sm', { type: 'button', onclick: () => systemSheet.open('devices') }, icon('devices'), el('span', 'Devices & passkeys')),
      el('a.ds-btn.secondary.sm', { href: recoveryHref('locked'), dataset: { action: 'home-recovery-link' } }, icon('shield'), el('span', 'Recover or replace Home Tendril')),
    ),
  );
}

try {
  configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
  const profileId = browserProfileId(configuration.applicationId);
  const { viewId } = openPageStorage({ profileId });
  const attachment = await openBrowserOwner({
    workerUrl: new URL('./worker.mjs', import.meta.url),
    profileId,
    applicationId: configuration.applicationId,
    configuration,
    context: { viewId },
    timeoutMs: 30_000,
  });
  session = attachment.session;
  scopeParam = configuration?.params?.scope || 'account';
  shell.setSubtitle(scopeParam === 'account' ? 'Personal E2EE Home & template library' : `${scopeParam} · Org Home & template library`);
  scopeBadge.textContent = scopeParam === 'account' ? 'Personal Home' : scopeParam;
  publishHint.textContent = `tendril template publish <name> --to ${scopeParam}`;
  homeLinkCmd.textContent = scopeParam === 'account' ? 'tendril home link <page-slug>' : `tendril home link <page-slug> --org ${scopeParam.replace(/^org:/u, '')}`;
  shell.bindSession(session);

  session.extensions?.subscribe?.(msg => {
    if (msg?.topic === 'admission') renderAdmissionRecoveryBanner(msg.state);
  });
  void session.extensions?.call?.('admission.state', []).then(renderAdmissionRecoveryBanner).catch(() => {});

  attachHomeSharingResponder({session,getPageSecret,isAllowedOrigin:(origin,logId)=>cachedLinks.some(item=>item.origin===origin && item.log_id===logId)});
  responder = attachHomeUnlockResponder({
    getPageSecret: async () => null,
    isAllowedOrigin: (origin, logId) => cachedLinks.some(item => item.origin === origin && item.log_id === logId),
    confirmOrigin: confirmBounceOrigin,
  });

  session.onChange?.(() => void renderDirectory());
  await renderDirectory();
  void refreshStewardStatus();
  void refreshAccountOverview();

  async function checkBounceHash() {
    const bounce = await responder.handleBounceHash(location.hash);
    if (!bounce.handled) return;
    if (bounce.redirectUrl) {
      location.replace(bounce.redirectUrl);
      return;
    }
    try { history.replaceState(null, '', location.pathname + location.search); } catch {}
    if (bounce.reason === 'credential_missing') {
      switchTab('unlock');
      toast('Enroll this page from your personal Home first.', { tone: 'warn' });
    } else if (bounce.reason === 'origin_denied') {
      toast('Unlock request cancelled.');
    }
  }
  window.addEventListener('hashchange', () => { void checkBounceHash(); });
  await checkBounceHash();
} catch (err) {
  recoveryBannerSlot.replaceChildren(
    el('strong', 'Could not start your Home Tendril'),
    el('p.ds-muted', { style: 'margin:0' }, String(err?.message || err || 'Startup failed.')),
    el('div.home-bounce-actions',
      el('button.ds-btn.sm', { type: 'button', onclick: () => location.reload() }, 'Reload'),
      el('a.ds-btn.secondary.sm', { href: recoveryHref('boot'), dataset: { action: 'home-recovery-link' } }, icon('shield'), el('span', 'Open Home recovery')),
    ),
  );
}
