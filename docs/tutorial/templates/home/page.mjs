import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createSourceRepo } from '@tendriller/core/source';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { mountDevices } from '@tendriller/kit/helpers/devices-view';
import { mountPageBranches } from '@tendriller/kit/helpers/branches-view';
import { mountDiagnosticsPanel } from '@tendriller/kit/helpers/diagnostics-panel';
import { attachHomeUnlockResponder, generateHomeKeyringSeed } from '@tendriller/kit/helpers/home-unlock';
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
let keyringReady = false;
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
      const handle = mountDiagnosticsPanel({ root: body, session });
      return () => handle?.close?.();
    }
  },
});

const pageSheet = mountSheet({
  path: '/page',
  title: id => cachedLinks.find(l => l.id === id)?.title ?? 'Linked page',
  render(id, body, sheet) {
    const item = cachedLinks.find(l => l.id === id);
    if (!item) {
      body.append(el('p.ds-muted', 'This linked page is no longer in your Home directory.'));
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
    stack.append(
      el('div.sheet-kv',
        el('small', 'Zero-server device unlock'),
        badge(item.log_id ? 'Pre-cleared with Home Keyring' : 'Standard link', item.log_id ? 'ok' : 'neutral'),
      ),
    );
    body.append(stack);

    const openBtn = el('button.ds-btn', {
      type: 'button',
      onclick: () => {
        if (responder) responder.openPage(item.url, { ...(item.log_id ? { logId: item.log_id } : {}) });
        else window.open(item.url, '_blank');
      },
    }, icon('external'), el('span', item.log_id ? 'Open (pre-cleared)' : 'Open page'));

    const removeBtn = el('button.ds-btn.danger.secondary', {
      type: 'button',
      onclick: async () => {
        if (!(await confirmInPlace(removeBtn, { message: `Remove “${item.title}” from Home?`, confirmLabel: 'Remove', cancelLabel: 'Keep' }))) return;
        await session.command('removeLink', { id: item.id });
        pageSheet.close();
        toast(`Removed “${item.title}”`);
        await renderDirectory();
      },
    }, 'Remove');

    sheet.footer.append(openBtn, removeBtn);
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
        { name: 'logId', label: 'Log ID (optional, for Home Keyring unlock)', placeholder: '64-hex logId (auto-filled by tendril home link)' },
        { name: 'notes', label: 'Private notes', type: 'multiline', help: 'Encrypted inside your Home Tendril; invisible to the host.' },
      ],
      async onSubmit(values) {
        let origin;
        try { origin = new URL(values.url).origin; } catch { throw new Error('Enter a valid https:// page URL.'); }
        const id = `link-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        await session.command('upsertLink', {
          id,
          title: String(values.title).trim(),
          url: String(values.url).trim(),
          origin,
          folder: String(values.folder || 'General').trim() || 'General',
          logId: String(values.logId || '').trim(),
          notes: String(values.notes || '').trim(),
        });
        addSheet.close();
        toast(`Linked “${values.title}”`);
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
for (const [id, label] of [['pages', 'Pages'], ['templates', 'Template Library'], ['unlock', 'Device Unlock']]) {
  const btn = el('button', {
    type: 'button',
    role: 'tab',
    'aria-selected': String(id === activeTab),
    onclick: () => switchTab(id),
  }, label);
  tabButtons[id] = btn;
  seg.append(btn);
}
const scopeBadge = badge('Personal Home', 'accent');
navBar.append(seg, scopeBadge);

const pagesWrap = el('div.home-card-stack');
const templatesWrap = el('div.home-card-stack', { hidden: true });
const unlockWrap = el('div.home-card-stack', { hidden: true });
shell.main.append(navBar, pagesWrap, templatesWrap, unlockWrap);

function switchTab(next) {
  activeTab = next;
  for (const [id, btn] of Object.entries(tabButtons)) btn.setAttribute('aria-selected', String(id === next));
  pagesWrap.hidden = next !== 'pages';
  templatesWrap.hidden = next !== 'templates';
  unlockWrap.hidden = next !== 'unlock';
  if (next === 'templates') void renderTemplates();
}

const linksCollection = mountCollection(pagesWrap, {
  items: null,
  href: item => pageSheet.href(item.id),
  toCard: item => ({
    title: item.title,
    subtitle: item.notes || item.url,
    icon: item.log_id ? '🔐' : '📄',
    tags: [item.folder || 'General'],
    at: item.updated_at ? new Date(item.updated_at) : null,
    badge: item.log_id ? { text: 'Pre-cleared', tone: 'ok' } : null,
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

const publishHint = el('code', 'tendril template publish <name> --to account');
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
    body: 'Publish any local template into this Home Tendril’s encrypted chronolog/source repository.',
  },
});
templatesWrap.prepend(el('div.ds-card',
  el('div.ds-section-head', el('strong', 'Self-hosted Template Library'), copyButton('tendril template sources', { label: 'Copy CLI check' })),
  el('div.home-code-row', publishHint, copyButton('tendril template publish <name> --to account', { label: 'Copy publish' })),
));

const keyringPill = badge('Checking…', 'neutral');
const rotateBtn = el('button.ds-btn.secondary.sm', {
  type: 'button',
  onclick: async () => {
    if (!session) return;
    if (keyringReady && !(await confirmInPlace(rotateBtn, { message: 'Rotate Home Keyring seed? Linked pages will need re-linking.', confirmLabel: 'Rotate', cancelLabel: 'Keep' }))) return;
    await session.command('setKeyringSeed', { seed: generateHomeKeyringSeed() });
    toast(keyringReady ? 'Home Keyring rotated' : 'Home Keyring enabled');
    await renderDirectory();
  },
}, 'Enable Home Keyring');

unlockWrap.append(el('section.ds-card',
  el('div.ds-section-head',
    el('div', { style: 'display:flex;align-items:center;gap:.45rem' },
      el('strong', 'Zero-Server Home Keyring'),
      whatsThis('Each linked page receives only its own HKDF-derived secret via first-party postMessage or URL #fragment — never touching any server.'),
    ),
    keyringPill,
  ),
  el('p.ds-muted', { style: 'margin:0' },
    'Link any page with `tendril home link <slug>` so every device logged into this Home Tendril opens it in one round trip — even with zero agents online and without WebAuthn PRF.'),
  el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' }, rotateBtn),
));

async function getKeyringSeed() {
  if (!session) return null;
  const res = await session.query('home', { kind: 'keyring' });
  return res?.seed ?? null;
}

async function renderDirectory() {
  if (!session) return;
  const res = await session.query('home', {});
  cachedLinks = res?.links ?? [];
  cachedFolders = res?.folders ?? [];
  keyringReady = Boolean(res?.keyringReady);
  linksCollection.setItems(cachedLinks);
  keyringPill.replaceWith(badge(keyringReady ? 'Active (E2EE)' : 'Not enabled', keyringReady ? 'ok' : 'neutral'));
  rotateBtn.textContent = keyringReady ? 'Rotate Home Keyring' : 'Enable Home Keyring';
}

async function renderTemplates() {
  if (!session) return;
  try {
    const repo = createSourceRepo(session);
    const tree = await repo.tree(undefined, { limit: 5000 });
    const manifests = (tree.files ?? []).filter(f => /^templates\/[a-z][a-z0-9-]{0,47}\/template\.json$/u.test(f.path));
    const found = [];
    for (const file of manifests) {
      const read = await repo.read(tree.commitSha, file.path);
      found.push(JSON.parse(new TextDecoder().decode(read.bytes)));
    }
    cachedTemplates = found;
    templatesCollection.setItems(found);
  } catch (error) {
    templatesCollection.setError({ title: 'Could not read template library', detail: String(error?.message || error), retry: () => void renderTemplates() });
  }
}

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
shell.bindSession(session);

responder = attachHomeUnlockResponder({
  getSeed: getKeyringSeed,
  isAllowedOrigin: origin => cachedLinks.some(item => item.origin === origin),
  confirmOrigin: ({ origin }) => window.confirm(`Allow Home Keyring pre-cleared unlock for ${origin}?`),
});

session.onChange?.(() => void renderDirectory());
await renderDirectory();

const bounce = await responder.handleBounceHash(location.hash);
if (bounce.handled && bounce.redirectUrl) {
  location.replace(bounce.redirectUrl);
}
