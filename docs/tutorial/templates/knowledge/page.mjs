import { mountPageBranches } from '@tendriller/kit/helpers/branches-view';
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createLiveView, createViewStore } from '@chronolog/peer-session/browser';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { mountDevices } from '@tendriller/kit/helpers/devices-view';
import { mountGovernanceBanner } from '@tendriller/kit/helpers/governance';
import { enableHostedMcp } from '@tendriller/kit/helpers/hosted-mcp';
import { deriveKnowledge } from './domain.mjs';
import { adoptedSnapshotReads, liveViewKey, liveViewStorage, persistedSnapshot, syncState, zeroRecordState } from '@tendriller/kit/helpers/persisted-view';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { addPrivateGroupMember, createPrivateGroup, isSealedCell, listPrivateGroups, sealForGroup, sealedGroupOf, unsealRows } from '@tendriller/kit/helpers/private-rows';
import { mountVisibilityLabel } from '@tendriller/kit/helpers/visibility';

import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { pageElement, untilLocalOpen } from '@tendriller/kit/helpers/page-element';
const $ = sel => pageElement(sel);
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
// Removed from this device while the configuration loaded: start nothing more.
await untilLocalOpen();
const profileId = browserProfileId(configuration.applicationId);
// Drafts; every write is a no-op once a removal wipe starts.
const { storage, viewId } = openPageStorage({ profileId });
const local = createViewStore({ storage, applicationId: configuration.applicationId, profileId, viewId });
const viewKey = liveViewKey('knowledge');
const readDraft = (k, fb) => { try { return local.readDraft(k) ?? fb; } catch { return fb; } };
const writeDraft = (k, v) => { try { local.writeDraft(v, k); } catch {} };

let session, attachment, live, devices, pageBranches, govBanner, hostedMcp, offChange, stopScopeVisibility;
let activeTag = '';
let activeTopic = 'memory';
let canWrite = false;
let canReadPersonal = false;
// Plaintext of sealed bodies this device opened (null: not a member of that private group).
const opened = new Map();
let lastSnapshot = null;
// The latest session status: a first-visit snapshot renders at once, marked "Syncing…" until the device is current;
// an uninitialized or empty database is claimed only once the device is current.
let syncStatus = null;

async function openSealed(bodies) {
  const pending = [...new Set(bodies)].filter(body => isSealedCell(body) && !opened.has(body));
  if (!pending.length || !session) return false;
  const rows = await unsealRows(session, pending.map(body => ({ body }))).catch(() => pending.map(() => ({ body: null })));
  pending.forEach((body, i) => opened.set(body, typeof rows[i]?.body === 'string' ? rows[i].body : null));
  return true;
}

async function refreshGroups(selected = $('#mem-visibility').value) {
  if (!session) return;
  const groups = await listPrivateGroups(session).catch(() => []);
  const options = [new Option('Everyone admitted to this page', ''),
    ...groups.map(id => new Option(`Private group ${id.slice(0, 8)}`, id))];
  $('#mem-visibility').replaceChildren(...options);
  $('#mem-visibility').value = groups.includes(selected) ? selected : '';
}

const draft = readDraft('draft', {});
for (const id of ['mem-id', 'mem-title', 'mem-body', 'mem-tags']) {
  const el = $('#' + id);
  el.value = draft[id] ?? '';
  el.addEventListener('input', () => { draft[id] = el.value; writeDraft('draft', draft); });
}

function setWriteEnabled(enabled) {
  canWrite = enabled;
  const allowHere = enabled && (activeTopic === 'memory' || canReadPersonal);
  for (const btn of document.querySelectorAll('[data-write]')) btn.disabled = !allowHere;
}

async function refreshAdmission() {
  if (!session) return;
  const adm = await session.extensions.call('admission.state', []).catch(() => null);
  setWriteEnabled(adm ? adm.canWrite !== false : true);
}

async function refreshScopeAccess() {
  if (!session?.groups?.visibility) { canReadPersonal = false; return; }
  const vis = await session.groups.visibility('personal').catch(() => ({ canRead: false }));
  canReadPersonal = vis?.canRead === true;
  setWriteEnabled(canWrite);
}

function mountScopeVisibility() {
  stopScopeVisibility?.();
  stopScopeVisibility = null;
  if (!session) return;
  stopScopeVisibility = mountVisibilityLabel($('#scope-visibility'), session, activeTopic);
}

function setActiveTopic(topic) {
  activeTopic = topic === 'personal' ? 'personal' : 'memory';
  activeTag = '';
  for (const [id, selected] of [['scope-memory', activeTopic === 'memory'], ['scope-personal', activeTopic === 'personal']]) {
    const el = $('#' + id);
    el.setAttribute('aria-selected', String(selected));
    el.setAttribute('aria-pressed', String(selected));
  }
  mountScopeVisibility();
  setWriteEnabled(canWrite);
  void refreshSearch();
}

function renderResults(snapshot) {
  lastSnapshot = snapshot;
  const data = snapshot.value;
  void openSealed(data.items.map(item => item.body)).then(changed => { if (changed && lastSnapshot === snapshot) renderResults(snapshot); });
  if (!snapshot.stale) $('#view-error').hidden = true;
  const sync = syncState(syncStatus, { stale: snapshot.stale === true });
  const zero = zeroRecordState(syncStatus?.extensions?.history ?? null, { empty: 'No matching memories yet.' });
  $('#init-banner').hidden = data.initialized || zero.kind !== 'empty';
  $('#summary').textContent = data.initialized
    ? `${data.items.length} shown of ${data.total} memories · mode: ${data.mode} · rev ${snapshot.revision.digest.slice(0, 10)}${sync.text ? ` · ${sync.text}` : ''}`
    : zero.kind !== 'empty' ? zero.text
    : 'Database not initialized yet — click Initialize memory database to create FTS5 + sqlite-vec tables.';
  $('#summary').dataset.sync = sync.kind;

  const tagButtons = [
    (() => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'pill'; b.textContent = 'All';
      b.setAttribute('aria-pressed', String(activeTag === ''));
      b.onclick = () => { activeTag = ''; void refreshSearch(); };
      return b;
    })(),
    ...data.tags.map(t => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'pill'; b.textContent = `#${t.name} (${t.count})`;
      b.setAttribute('aria-pressed', String(activeTag === t.name));
      b.onclick = () => { activeTag = activeTag === t.name ? '' : t.name; void refreshSearch(); };
      return b;
    }),
  ];
  $('#tag-bar').replaceChildren(...tagButtons);

  if (!data.items.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = data.initialized ? zero.text : '';
    $('#results').replaceChildren(empty);
    return;
  }

  const cards = data.items.map(item => {
    const card = document.createElement('article');
    card.className = 'mem';
    const h3 = document.createElement('h3');
    h3.textContent = item.title;
    const p = document.createElement('p');
    const sealed = isSealedCell(item.body), plain = sealed ? opened.get(item.body) : item.body;
    p.textContent = !sealed ? item.body
      : plain === undefined ? 'Private note: opening…'
        : plain === null ? 'Private note: shared with a private group this device is not in.' : plain;
    if (sealed) p.dataset.private = sealedGroupOf(item.body) ?? '';
    const meta = document.createElement('div');
    meta.className = 'meta';
    const parts = [item.id];
    if (item.tags.length) parts.push(item.tags.map(t => `#${t}`).join(' '));
    if (item.score !== null) parts.push(`score ${item.score.toFixed(4)}`);
    if (item.vectorDistance !== null) parts.push(`vec dist ${item.vectorDistance.toFixed(3)}`);
    meta.textContent = parts.join(' · ');

    const actions = document.createElement('div');
    actions.className = 'row';
    actions.style.marginTop = '8px';
    const editBtn = document.createElement('button');
    editBtn.type = 'button'; editBtn.className = 'secondary'; editBtn.textContent = 'Edit';
    editBtn.disabled = sealed && typeof plain !== 'string';
    editBtn.onclick = () => {
      $('#mem-id').value = item.id;
      $('#mem-title').value = item.title;
      $('#mem-body').value = sealed ? plain ?? '' : item.body;
      $('#mem-tags').value = item.tags.join(', ');
      $('#mem-visibility').value = sealed ? sealedGroupOf(item.body) ?? '' : '';
      for (const id of ['mem-id', 'mem-title', 'mem-body', 'mem-tags']) draft[id] = $('#' + id).value;
      writeDraft('draft', draft);
      $('#mem-title').focus();
    };
    const delBtn = document.createElement('button');
    delBtn.type = 'button'; delBtn.className = 'secondary'; delBtn.textContent = 'Delete';
    delBtn.dataset.write = '';
    delBtn.disabled = !(canWrite && (activeTopic === 'memory' || canReadPersonal));
    delBtn.onclick = () => void runCommand('deleteMemory', { topic: activeTopic, id: item.id });
    actions.append(editBtn, delBtn);
    card.append(h3, p, meta, actions);
    return card;
  });
  $('#results').replaceChildren(...cards);
}

async function refreshSearch() {
  if (!session) return;
  if (activeTopic === 'personal' && !canReadPersonal) {
    $('#view-error').hidden = true;
    $('#init-banner').hidden = true;
    $('#summary').textContent = 'Personal memories are encrypted for the owner’s devices only (agents excluded).';
    $('#tag-bar').replaceChildren();
    $('#results').replaceChildren();
    return;
  }
  const view = await session.readView();
  try {
    const value = await deriveKnowledge(view, {
      topic: activeTopic,
      query: $('#search-q').value,
      mode: $('#search-mode').value,
      tag: activeTag,
    });
    renderResults({ revision: view.revision, value });
  } catch (err) {
    $('#view-error').hidden = false;
    $('#view-error').textContent = err.message ?? String(err);
  } finally {
    await view.release();
  }
}

async function runCommand(name, input) {
  if (!session) return;
  $('#status').textContent = `Submitting ${name}…`;
  try {
    const op = await session.command(name, input, { operationId: crypto.randomUUID() });
    const inspected = await op.inspect();
    $('#status').textContent = `Stored ${name} (${inspected.materialized?.outcome ?? 'pending'})`;
    await refreshSearch();
  } catch (err) {
    $('#status').textContent = err.message ?? String(err);
  }
}

$('#scope-memory').addEventListener('click', () => setActiveTopic('memory'));
$('#scope-personal').addEventListener('click', () => setActiveTopic('personal'));
$('#search-q').addEventListener('input', () => void refreshSearch());
$('#search-mode').addEventListener('change', () => void refreshSearch());
$('#init-btn').addEventListener('click', () => void runCommand('initialize', activeTopic === 'personal' ? { topic: 'personal' } : null));
$('#mem-clear').addEventListener('click', () => {
  for (const id of ['mem-id', 'mem-title', 'mem-body', 'mem-tags']) { $('#' + id).value = ''; draft[id] = ''; }
  writeDraft('draft', draft);
});
$('#mem-form').addEventListener('submit', async e => {
  e.preventDefault();
  const id = $('#mem-id').value.trim() || `mem-${crypto.randomUUID().slice(0, 8)}`;
  const title = $('#mem-title').value.trim();
  const text = $('#mem-body').value.trim();
  const tags = $('#mem-tags').value.split(',').map(s => s.trim()).filter(Boolean);
  const group = $('#mem-visibility').value;
  if (!title || !text || !session) return;
  let body = text;
  if (group) {
    try { body = await sealForGroup(session, group, text); opened.set(body, text); }
    catch (err) { $('#status').textContent = `Could not seal to the private group: ${err.message ?? String(err)}`; return; }
  }
  void runCommand('upsertMemory', { topic: activeTopic, id, title, body, tags });
});
$('#group-new').addEventListener('click', async () => {
  if (!session) return;
  $('#status').textContent = 'Creating a private group…';
  try {
    const groupId = await createPrivateGroup(session);
    await refreshGroups(groupId);
    $('#status').textContent = `Private group ${groupId.slice(0, 8)} created. Add members by public key (see Devices & access).`;
  } catch (err) { $('#status').textContent = err.message ?? String(err); }
});
$('#group-add').addEventListener('click', async () => {
  const group = $('#mem-visibility').value, member = $('#group-member').value.trim();
  if (!session) return;
  if (!group) { $('#status').textContent = 'Choose a private group first.'; return; }
  if (!/^[0-9a-f]{64}$/u.test(member)) { $('#status').textContent = 'Enter the member device or agent public key (64 hex).'; $('#group-member').focus(); return; }
  try {
    await addPrivateGroupMember(session, group, member);
    $('#group-member').value = '';
    $('#status').textContent = `Added ${member.slice(0, 8)} to private group ${group.slice(0, 8)}.`;
  } catch (err) { $('#status').textContent = err.message ?? String(err); }
});

// Stale-while-revalidate first paint: this device's last snapshot, before the Worker opens.
void persistedSnapshot(viewKey, profileId).then(saved => { if (saved && !live?.snapshot) try { renderResults(saved); } catch { /* repainted by the live view */ } });

try {
  attachment = await openBrowserOwner({
    workerUrl: new URL('./worker.mjs', import.meta.url),
    profileId,
    applicationId: configuration.applicationId,
    configuration,
    requiresDedicatedWorker: true,
    context: { viewId },
    timeoutMs: 30_000,
    // Transient failures (host unreachable, 429, 5xx, timeouts) retry by themselves.
    onRetry: ({ delayMs }) => { $('#session-status').textContent = `The host could not be reached. Opening retries in ${Math.ceil(delayMs / 1000)} s.`; },
  });
  session = attachment.session;
  syncStatus = session.status ?? null;
  // Lets the runtime observe this device's admission (confirmed-removal wipe) and host delivery (durable storage).
  window.tendril?.transport?.install(session);
  govBanner = mountGovernanceBanner({ root: $('#governance-slot'), session });
  hostedMcp = enableHostedMcp({ session, label: 'Knowledge & AI Memory' });
  devices = mountDevices({ root: $('#devices'), session, configuration });
  pageBranches = mountPageBranches({ root: $('#branches'), session, configuration });
  // Re-render when the catch-up state changes (Syncing…, then the page's own empty state).
  session.onStatus?.(status => {
    const changed = syncState(status).kind !== syncState(syncStatus).kind || (status.extensions?.history ?? null) !== (syncStatus?.extensions?.history ?? null);
    syncStatus = status;
    void refreshAdmission();
    if (changed && lastSnapshot) renderResults(lastSnapshot);
  });
  // The first result renders as soon as the session can read it; nothing here waits for admission.
  live = createLiveView(
    adoptedSnapshotReads(session),
    view => deriveKnowledge(view, { topic: activeTopic, query: $('#search-q').value, mode: $('#search-mode').value, tag: activeTag }),
    {
      persistKey: viewKey,
      storage: liveViewStorage(profileId),
      onError(err) { $('#view-error').hidden = false; $('#view-error').textContent = err.message ?? String(err); },
    },
  );
  live.subscribe(snapshot => {
    if (activeTopic === 'memory') renderResults(snapshot);
    else void refreshSearch();
  });
  await refreshAdmission();
  await refreshScopeAccess();
  mountScopeVisibility();
  $('#session-status').textContent = 'Local encrypted database ready (offline-capable).';
  await refreshGroups();
  // Keys for groups this device was added to arrive with replication.
  offChange = session.onChange?.(() => { opened.forEach((value, key) => { if (value === null) opened.delete(key); }); void refreshAdmission(); void refreshGroups(); void refreshScopeAccess(); });
} catch (err) {
  $('#session-status').textContent = `Could not open local session: ${err.message ?? String(err)}`;
}
let shutDown = false;
function shutdown() { if (shutDown) return; shutDown = true; stopScopeVisibility?.(); offChange?.(); live?.close(); devices?.close(); pageBranches?.close(); govBanner?.destroy(); hostedMcp?.close(); void attachment?.detach().catch(() => {}); }
window.addEventListener('pagehide', event => { if (!event.persisted) shutdown(); });
// A removal wipe (or "Sign out and remove") replaces this document: stop every view and listener first.
window.tendril?.local?.onClose?.(shutdown);
