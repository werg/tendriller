import { createSourceRepo } from '@tendriller/core/source';
import { connectConfiguredPage } from '@tendriller/kit/connection';
import { attachHomeUnlockResponder, generateHomeKeyringSeed } from '@tendriller/kit/helpers/home-unlock';
import { definition } from './domain.mjs';

const statusEl = document.getElementById('status');
const scopePill = document.getElementById('scope-pill');
const linksGrid = document.getElementById('links-grid');
const templatesGrid = document.getElementById('templates-grid');
const keyringStatus = document.getElementById('keyring-status');
const pageSearch = document.getElementById('page-search');
const addForm = document.getElementById('add-link-form');

let session = null;
let responder = null;
let cachedLinks = [];
let scopeParam = 'account';

for (const btn of document.querySelectorAll('.tab')) {
  btn.addEventListener('click', () => {
    const active = btn.dataset.tab;
    for (const b of document.querySelectorAll('.tab')) b.setAttribute('aria-selected', String(b.dataset.tab === active));
    for (const name of ['pages', 'templates', 'unlock']) {
      document.getElementById(`panel-${name}`).hidden = name !== active;
    }
    if (active === 'templates') void renderTemplates();
  });
}

document.getElementById('toggle-add').addEventListener('click', () => {
  addForm.hidden = !addForm.hidden;
});

async function getKeyringSeed() {
  if (!session) return null;
  const res = await session.query('home', { kind: 'keyring' });
  return res?.seed ?? null;
}

async function renderDirectory() {
  if (!session) return;
  const res = await session.query('home', { q: pageSearch.value });
  cachedLinks = res?.links ?? [];
  keyringStatus.textContent = res?.keyringReady ? 'Home Keyring active (E2EE)' : 'Not initialized yet';
  linksGrid.replaceChildren();
  if (!cachedLinks.length) {
    const empty = document.createElement('div');
    empty.className = 'muted';
    empty.textContent = 'No linked pages yet. Click "+ Link page" or run `tendril home link <slug>`.';
    linksGrid.append(empty);
    return;
  }
  for (const item of cachedLinks) {
    const card = document.createElement('article');
    card.className = 'card';
    const top = document.createElement('div');
    top.className = 'row';
    const title = document.createElement('strong');
    title.textContent = item.title;
    const folder = document.createElement('span');
    folder.className = 'pill';
    folder.textContent = item.folder || 'General';
    top.append(title, folder);
    card.append(top);
    if (item.notes) {
      const notes = document.createElement('div');
      notes.className = 'muted';
      notes.textContent = item.notes;
      card.append(notes);
    }
    const actions = document.createElement('div');
    actions.className = 'row';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.textContent = item.log_id ? 'Open (pre-cleared)' : 'Open';
    openBtn.onclick = () => {
      if (responder) responder.openPage(item.url, { ...(item.log_id ? { logId: item.log_id } : {}) });
      else window.open(item.url, '_blank');
    };
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'ghost';
    removeBtn.textContent = 'Remove';
    removeBtn.onclick = () => session.command('removeLink', { id: item.id }).then(renderDirectory);
    actions.append(openBtn, removeBtn);
    card.append(actions);
    linksGrid.append(card);
  }
}

async function renderTemplates() {
  if (!session) return;
  templatesGrid.replaceChildren();
  try {
    const repo = createSourceRepo(session);
    const tree = await repo.tree(undefined, { limit: 5000 });
    const manifests = (tree.files ?? []).filter(f => /^templates\/[a-z][a-z0-9-]{0,47}\/template\.json$/u.test(f.path));
    if (!manifests.length) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = `No templates published yet. Run \`tendril template publish <name> --to ${scopeParam}\`.`;
      templatesGrid.append(empty);
      return;
    }
    for (const file of manifests) {
      const read = await repo.read(tree.commitSha, file.path);
      const manifest = JSON.parse(new TextDecoder().decode(read.bytes));
      const card = document.createElement('article');
      card.className = 'card';
      const top = document.createElement('div');
      top.className = 'row';
      const title = document.createElement('strong');
      title.textContent = `${manifest.icon ? manifest.icon + ' ' : ''}${manifest.title || manifest.name}`;
      const ver = document.createElement('span');
      ver.className = 'pill';
      ver.textContent = `v${manifest.version}`;
      top.append(title, ver);
      const desc = document.createElement('div');
      desc.className = 'muted';
      desc.textContent = manifest.description || '';
      const cmd = document.createElement('code');
      cmd.textContent = `tendril template install ${manifest.name} --from ${scopeParam}`;
      card.append(top, desc, cmd);
      templatesGrid.append(card);
    }
  } catch (error) {
    const err = document.createElement('div');
    err.className = 'muted';
    err.textContent = `Could not read template library: ${error?.message || error}`;
    templatesGrid.append(err);
  }
}

addForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!session) return;
  const data = new FormData(addForm);
  const url = String(data.get('url') ?? '').trim();
  const origin = new URL(url).origin;
  const id = `link-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  await session.command('upsertLink', {
    id,
    title: String(data.get('title') ?? '').trim(),
    url,
    origin,
    folder: String(data.get('folder') ?? 'General').trim() || 'General',
    logId: String(data.get('logId') ?? '').trim(),
    notes: String(data.get('notes') ?? '').trim(),
  });
  addForm.reset();
  addForm.hidden = true;
  await renderDirectory();
});

document.getElementById('refresh-templates').addEventListener('click', () => void renderTemplates());
document.getElementById('init-keyring').addEventListener('click', async () => {
  if (!session) return;
  await session.command('setKeyringSeed', { seed: generateHomeKeyringSeed() });
  await renderDirectory();
});
pageSearch.addEventListener('input', () => void renderDirectory());

const connected = await connectConfiguredPage({ definition });
session = connected.session;
scopeParam = connected.configuration?.params?.scope || 'account';
scopePill.textContent = scopeParam === 'account' ? 'Personal E2EE Home' : `Org Home · ${scopeParam}`;
statusEl.textContent = 'Local-first · E2EE synced';

responder = attachHomeUnlockResponder({
  getSeed: getKeyringSeed,
  isAllowedOrigin: origin => cachedLinks.some(item => item.origin === origin),
  confirmOrigin: ({ origin }) => window.confirm(`Allow Home Keyring pre-cleared unlock for ${origin}?`),
});

session.subscribe?.(() => void renderDirectory());
await renderDirectory();

// Handle incoming top-level `#home-admit=...` bounce after directory is loaded.
const bounce = await responder.handleBounceHash(location.hash);
if (bounce.handled && bounce.redirectUrl) {
  location.replace(bounce.redirectUrl);
}
