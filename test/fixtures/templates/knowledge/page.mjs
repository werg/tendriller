import { mountPageForks } from '@tendriller/kit/helpers/forks-view';
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createLiveView, createViewStore } from '@chronolog/peer-session/browser';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { mountDevices } from '@tendriller/kit/helpers/devices-view';
import { mountGovernanceBanner } from '@tendriller/kit/helpers/governance';
import { enableHostedMcp } from '@tendriller/kit/helpers/hosted-mcp';
import { deriveKnowledge, knowledgeCommandName } from './domain.mjs';
import { currentSnapshotReads, liveViewKey, liveViewStorage, persistedSnapshot, syncState, zeroRecordState } from '@tendriller/kit/helpers/persisted-view';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { addPrivateGroupMember, createPrivateGroup, isSealedCell, listPrivateGroups, sealForGroup, sealedGroupOf, unsealRows, PRIVATE_GROUPS_TOPIC } from '@tendriller/kit/helpers/private-rows';
import { visibilityLabel } from '@tendriller/kit/helpers/visibility';
import {
  adoptDesign, mountAppShell, mountSheet, mountCollection, mountFieldEditor, createAgentSuggestions, localSuggestions,
  emptyState, identityChip, setIdentityResolver, timeAgo, toast, confirmInPlace, whatsThis, badge, chip, el, icon, renderValue,
} from '@tendriller/kit/ui/design';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { pageElement, untilLocalOpen } from '@tendriller/kit/helpers/page-element';

// A shared memory: write down what's worth keeping, find it again by the words you remember or by what
// it meant. Every memory opens on its own page (#/memory/<id>); editing happens in a sheet (#/edit/<id>).
// Search runs inside the encrypted database on this device (full-text + vector, no server, no API key).
const $ = sel => pageElement(sel);
adoptDesign(document);
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
// Removed from this device while the configuration loaded: start nothing more.
await untilLocalOpen();
const profileId = browserProfileId(configuration.applicationId);
// Drafts; every write is a no-op once a removal wipe starts.
const { storage, viewId } = openPageStorage({ profileId });
const local = createViewStore({ storage, applicationId: configuration.applicationId, profileId, viewId });
// Persist only the Shared view. Personal queries never enter this snapshot cache.
const viewKey = liveViewKey('knowledge-shared');
const readDraft = (k, fb) => { try { return local.readDraft(k) ?? fb; } catch { return fb; } };
const writeDraft = (k, v) => { try { local.writeDraft(v, k); } catch { /* storage closed */ } };

let session, attachment, live, reads, devices, pageForks, govBanner, hostedMcp, offChange, agent = null, me = null;
let canWrite = false, canReadPersonal = false, syncStatus = null, lastSnapshot = null, members = [], openError = null, retryNotice = '';
// Plaintext of sealed bodies this device opened (null: not in that private circle).
const opened = new Map();
// Private circles this device holds, with the people in each (for names like "You, Maya and Theo").
let circles = [];
const params = { topic: 'memory', query: '', mode: 'hybrid', tag: '' };
let data = { initialized: false, items: [], tags: [], total: 0 };
let viewReady = false, scopeRevision = 0, searchRevision = 0, accessRevision = 0;

// ───────────────────────────────────────── words
const MODES = [
  { id: 'hybrid', label: 'Best match', hint: 'Your words and their meaning, ranked together' },
  { id: 'keyword', label: 'Exact words', hint: 'Only memories containing your words' },
  { id: 'semantic', label: 'Similar meaning', hint: 'Close in meaning, even with different words' },
];
const STARTERS = [
  { emoji: '🧭', label: 'A decision', title: 'Decision: ', body: 'What we decided:\n\nWhy:\n\nWhat we ruled out:', tags: ['decision'] },
  { emoji: '🛠', label: 'How something works', title: 'How ', body: 'In short:\n\nSteps:\n1. ', tags: ['how-to'] },
  { emoji: '👤', label: 'About a person', title: '', body: 'Role:\nGood to know:\n', tags: ['people'] },
  { emoji: '🔗', label: 'A link worth keeping', title: '', body: 'https://\n\nWhy it matters:', tags: ['link'] },
];
/** @type {[RegExp, string][]} */
const KIND_ICONS = [[/decision|decided/i, '🧭'], [/how|guide|steps|setup/i, '🛠'], [/people|person|contact/i, '👤'], [/link|https?:/i, '🔗'],
  [/idea|maybe/i, '💡'], [/meeting|call/i, '📅'], [/bug|issue|incident/i, '🐞'], [/recipe|cook/i, '🍳'], [/travel|trip/i, '🧳'], [/password|wifi|key/i, '🔑']];
const memoryIcon = item => {
  if (isSealedCell(item.body) && typeof opened.get(item.body) !== 'string') return '🔒';
  const hay = `${item.tags.join(' ')} ${item.title}`;
  return KIND_ICONS.find(([re]) => re.test(hay))?.[1] ?? '🧠';
};
const plainBody = item => (isSealedCell(item.body) ? opened.get(item.body) : item.body);
const preview = item => {
  const text = plainBody(item);
  if (text === undefined) return 'Private · opening…';
  if (text === null) return 'Private · shared with a circle you’re not in';
  return text.replace(/\s+/g, ' ').trim().slice(0, 160);
};
/** @type {(item: any) => any} */
const when = item => { const t = Date.parse(`${(item.updatedAt || item.createdAt || '').replace(' ', 'T')}Z`); return Number.isNaN(t) ? null : new Date(t); };
const matchWhy = item => {
  if (!params.query || item.score == null) return null;
  const words = item.lexicalRank != null, meaning = item.vectorDistance != null;
  return words && meaning ? 'Your words, and close in meaning' : words ? 'Contains your words' : meaning ? closeness(item.vectorDistance) : null;
};
// sqlite-vec cosine-style distance on normalized vectors: smaller is closer.
const closeness = d => (d < 0.6 ? 'Very close in meaning' : d < 0.95 ? 'Close in meaning' : 'Loosely related');
const slug = text => text.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').slice(0, 40).replace(/-+$/, '') || 'memory';
const listOf = names => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
const nameOf = key => {
  if (key === me) return 'You';
  const m = members.find(x => x.publicKey?.toLowerCase() === key);
  return m?.label && !/^(?:browser device|page creator)$/i.test(m.label) ? m.label : m?.subject === 'agent' ? 'An agent' : 'Someone';
};
const circleName = circle => (circle.members.length ? `${listOf(['You', ...circle.members.filter(k => k !== me).map(nameOf).filter((v, i, a) => a.indexOf(v) === i)])}` : 'A private circle');

// ───────────────────────────────────────── shell
$('#boot')?.remove();
const newButton = el('button.ds-btn.sm', { type: 'button', id: 'new-memory', disabled: true, title: 'Remember something', onclick: () => editor.open('new') }, icon('plus'), el('span', 'Remember something'));
const shell = mountAppShell(document.body, {
  icon: '🧠', title: document.title || 'Knowledge & AI memory', subtitle: 'Opening…', actions: [newButton],
  menu: [
    { section: 'This memory' },
    { label: 'Devices & access', hint: 'Invite people, add your phone', icon: 'devices', run: () => system.open('devices') },
    { label: 'Versions & forks', hint: 'Try changes on a copy', icon: 'branch', run: () => system.open('forks') },
    '-', { section: 'Behind the scenes' },
    { label: 'How search works', hint: 'Words, meaning, and privacy', icon: 'info', run: () => system.open('search') },
  ],
});
shell.header.querySelector('.ds-apptitle p').id = 'summary';
const main = el('div.kn-main');
shell.main.append(main);

const governance = el('div', { id: 'governance-slot' });
const connectionStatus = el('p', { id: 'connection-status', role: 'status' });
const reconnect = el('button.ds-btn.sm', { type: 'button', hidden: true, onclick: () => location.reload() }, icon('refresh'), 'Try again');
const connectionBanner = el('div.banner', { hidden: true, dataset: { tone: 'warn' } }, icon('alert'), connectionStatus, reconnect);
const viewError = el('div.banner', { id: 'view-error', hidden: true, dataset: { tone: 'warn' }, role: 'alert' });

// Scope: shared with the page, or just for the owner (encrypted to the owner's devices; agents excluded).
const scopeWho = el('span.who', { id: 'scope-visibility', 'aria-live': 'polite' });
const scope = segmented('scope', [{ id: 'memory', label: 'Shared' }, { id: 'personal', label: '🔒 Just me' }], params.topic, value => {
  params.topic = value; params.tag = '';
  clearView();
  renderScope(); void refreshSearch();
});
const scopeRow = el('div.kn-scope', scope, scopeWho);
const modes = segmented('mode', MODES, params.mode, value => { params.mode = value; void refreshSearch(); });
for (const label of modes.querySelectorAll('label')) label.title = MODES.find(m => m.id === label.querySelector('input').value)?.hint ?? '';
const modeRow = el('div.kn-modes', modes, whatsThis('Best match blends both: memories with your exact words, and memories that mean something similar even when they use other words. It all runs on this device; nothing you search leaves it.', { title: 'How search works' }));
const tagRow = el('div.kn-tags.ds-chips', { role: 'toolbar', 'aria-label': 'Filter by tag', id: 'tag-bar' });
main.append(governance, connectionBanner, viewError, scopeRow);

const collection = mountCollection(main, {
  items: null, label: 'Memories', noun: ['memory', 'memories'],
  search: { placeholder: 'Search by words or meaning', label: 'Search memories', remote: query => { params.query = query; void refreshSearch(); },
    emptyHint: 'Try other words, or switch to “Similar meaning”.' },
  href: item => detail.href(item.id),
  toCard: item => ({ icon: memoryIcon(item), title: item.title, subtitle: preview(item), tags: item.tags.map(t => `#${t}`), at: when(item),
    meta: identityChip(item.author), badge: matchWhy(item) ? { text: matchWhy(item), tone: 'info' } : isSealedCell(item.body) ? { text: 'Private circle', tone: 'accent' } : null }),
  sorts: [
    { id: 'recent', label: 'Recently updated', compare: (a, b) => (when(b) ?? 0) - (when(a) ?? 0) || a.id.localeCompare(b.id) },
    { id: 'az', label: 'A–Z', compare: (a, b) => a.title.localeCompare(b.title) },
  ],
  empty: {
    icon: '🧠', title: 'Nothing remembered yet',
    body: 'Write down what’s worth keeping: decisions, how things work, people, links. Find it later by the words you remember or by what it meant.',
    action: { label: 'Remember something', icon: 'plus', run: () => editor.open('new') },
    suggestions: STARTERS.map(s => ({ label: `${s.emoji} ${s.label}`, run: () => startFrom(s) })),
  },
});
collection.element.id = 'results';
collection.toolbar.after(modeRow, tagRow);

function segmented(name, options, value, onChange) {
  return el('div.ds-seg', { role: 'radiogroup', 'aria-label': name === 'scope' ? 'Which memories' : 'Search by' }, options.map(o =>
    el('label', el('input', { type: 'radio', name: `kn-${name}`, value: o.id, checked: o.id === value, onchange: () => onChange(o.id) }), o.label)));
}

// ───────────────────────────────────────── a memory, opened
const detail = mountSheet({
  path: '/memory',
  title: id => byId(id)?.title ?? 'Memory',
  render(id, body, sheet) {
    let related = 0;
    const paint = () => {
      const ticket = ++related;
      body.replaceChildren(); sheet.footer.replaceChildren();
      const item = byId(id);
      if (!item) {
        sheet.setTitle('Not here right now');
        body.append(emptyState({ icon: 'search', title: 'This memory isn’t here right now',
          body: lastSnapshot ? 'It may have been deleted, or it lives in the other scope (Shared / Just me). The link still works if it comes back.' : 'Your memory is still opening…',
          action: { label: 'Back to all memories', run: () => detail.close() } }));
        return;
      }
      sheet.setTitle(item.title);
      const sealed = isSealedCell(item.body), text = plainBody(item);
      const circle = sealed ? circles.find(c => c.id === sealedGroupOf(item.body)) : null;
      body.append(el('div.mem-meta', identityChip(item.author), when(item) ? timeAgo(when(item)) : null,
        sealed ? badge(circle ? circleName(circle) : 'Private circle', 'accent') : params.topic === 'personal' ? badge('Just you', 'accent') : null));
      if (text === null) {
        body.append(el('div.sheet-section', el('div.locked', el('strong', '🔒 Shared with a private circle'),
          el('span', 'Only the people in that circle can read this. Ask one of them to add you.'))));
      } else {
        body.append(el('div.sheet-section', el('p.mem-body', { id: 'detail-text' }, text ?? 'Opening…')));
      }
      if (item.tags.length) {
        body.append(el('div.sheet-section', el('h3', 'Tags'), el('div.ds-chips', item.tags.map(t => chip(`#${t}`, { onClick: () => { detail.close(); setTag(t); } })))));
      }
      const why = matchWhy(item);
      if (why) body.append(el('div.sheet-section', el('h3', 'Why it showed up'), el('p', { style: 'margin:0' }, `${why} for “${params.query}”.`)));
      // Who can read: the page, the owner only, or a private circle you can add people to.
      const who = el('div.sheet-section', el('h3', 'Who can read it ', whatsThis('Titles and tags are visible to everyone on the page. The text of a private-circle memory is sealed so only the circle’s people can open it, even on shared devices.', { title: 'Privacy' })));
      if (circle) {
        who.append(el('ul.people', circle.members.map(key => el('li', identityChip(key)))));
        const outsiders = members.filter(m => m.publicKey && !circle.members.includes(m.publicKey.toLowerCase()) && m.subject !== 'agent');
        if (outsiders.length && canWrite) who.append(addToCircle(circle, outsiders));
      } else {
        who.append(el('p', { style: 'margin:0' }, sealed ? 'A private circle this device isn’t in.' : params.topic === 'personal' ? 'Only you, on your own devices. Agents can’t read it.' : 'Everyone on this page.'));
      }
      body.append(who);
      // Related memories: click-through to what's near in meaning.
      const relatedBox = el('ul.related', { 'aria-label': 'Related memories' });
      const relatedSection = el('div.sheet-section', { hidden: true }, el('h3', 'Related'), relatedBox);
      body.append(relatedSection);
      void findRelated(item).then(rows => {
        if (ticket !== related || !rows.length) return;
        relatedBox.replaceChildren(...rows.map(r => el('li', el('a', { href: detail.href(r.id) }, el('span', { 'aria-hidden': 'true' }, memoryIcon(r)), el('span.t', r.title), el('span.why', closeness(r.vectorDistance ?? 1))))));
        relatedSection.hidden = false;
      });
      const dev = el('details.ds-dev', el('summary', icon('code'), 'Developer details'));
      dev.addEventListener('toggle', () => { if (dev.open && dev.childElementCount === 1) dev.append(renderValue({ id: item.id, author: item.author, created: item.createdAt, updated: item.updatedAt, embeddings: item.embedModel || 'local (on this device)', score: item.score, vectorDistance: item.vectorDistance })); });
      body.append(dev);
      const edit = el('button.ds-btn', { type: 'button', id: 'edit', disabled: !canWrite || text === null || text === undefined, onclick: () => editor.open(item.id) }, icon('edit'), 'Edit');
      const remove = el('button.ds-btn.ghost', { type: 'button', id: 'delete', disabled: !canWrite }, icon('trash'), 'Delete');
      remove.addEventListener('click', async () => {
        if (!(await confirmInPlace(remove, { message: `Delete “${item.title.slice(0, 40)}”?`, confirmLabel: 'Delete' }))) return;
        const before = { ...item }, topic = params.topic;
        detail.close();
        if (await run('deleteMemory', { topic, id: before.id })) {
          toast('Memory deleted', { undo: () => void run('upsertMemory', { topic, id: before.id, title: before.title, body: before.body, tags: before.tags }) });
        }
      });
      sheet.footer.append(edit, remove);
    };
    paint();
    return { update: paint, destroy() { related++; } };
  },
});
function addToCircle(circle, outsiders) {
  const box = el('div.circle-box', el('p', 'Add someone from this page to the circle. They’ll be able to read every memory shared with it.'));
  const list = el('ul.people', outsiders.map(m => {
    const add = el('button.ds-btn.secondary.sm', { type: 'button' }, icon('plus'), 'Add');
    add.addEventListener('click', async () => {
      add.disabled = true;
      try { await addPrivateGroupMember(session, circle.id, m.publicKey.toLowerCase()); toast(`${nameOf(m.publicKey.toLowerCase())} can read this circle now`); await refreshCircles(); detail.refresh?.(); }
      catch (error) { add.disabled = false; toast(`Couldn’t add them: ${error.message ?? error}`, { tone: 'danger' }); }
    });
    return el('li', identityChip(m.publicKey.toLowerCase()), add);
  }));
  box.append(list);
  return el('details', el('summary', { style: 'cursor:pointer;font-weight:600' }, 'Add someone'), box);
}
async function findRelated(item) {
  if (!session || !viewReady) return [];
  const topic = params.topic, scopeAtRead = scopeRevision;
  const text = plainBody(item);
  const query = `${item.title} ${typeof text === 'string' ? text.slice(0, 400) : ''} ${item.tags.join(' ')}`.trim();
  const view = await session.readView().catch(() => null);
  if (!view) return [];
  try {
    const value = await deriveKnowledge(view, { topic, query, mode: 'semantic', limit: 5 });
    if (scopeAtRead !== scopeRevision || !viewReady || !value) return [];
    return value.items.filter(r => r.id !== item.id && r.vectorDistance != null && r.vectorDistance < 1.1).slice(0, 3);
  } catch { return []; } finally { await view.release(); }
}
const byId = id => viewReady ? data.items.find(item => item.id === id) ?? allItems.get(id) ?? null : null;
// Memories seen in the current scope, so search can hide a row without breaking its deep link.
const allItems = new Map();

// ───────────────────────────────────────── add or edit
const editor = mountSheet({
  path: '/edit',
  title: id => (id === 'new' ? 'Remember something' : 'Edit memory'),
  render(id, body, sheet) {
    if (!viewReady || (params.topic === 'personal' && !canReadPersonal)) {
      body.append(emptyState({ icon: 'shield', title: 'This memory is not ready to edit',
        body: 'Wait for this scope to open on your device. Your saved drafts stay here.' }));
      return;
    }
    const topic = params.topic, scopeAtOpen = scopeRevision;
    const existing = id === 'new' ? null : byId(id);
    if (id !== 'new' && !existing) { body.append(emptyState({ icon: 'search', title: 'This memory isn’t here right now', body: 'It may have been deleted on another device.' })); return; }
    if (!canWrite) body.append(el('div.banner', { dataset: { tone: 'warn' } }, icon('alert'), el('p', 'This browser can read this memory but can’t add to it yet. Ask the owner for access under Devices & access.')));
    sheet.setSubtitle(params.topic === 'personal' ? 'Just for you: encrypted to your own devices.' : 'Everyone on this page can find it, unless you choose a private circle.');
    const draftKey = `edit:${params.topic}:${id}`;
    const startValue = pendingStarter ?? (existing ? { title: existing.title, body: plainBody(existing) ?? '', tags: existing.tags, who: sealedGroupOf(existing.body) ?? '' } : {});
    pendingStarter = null;
    const whoOptions = () => [{ value: '', label: params.topic === 'personal' ? 'Just me' : 'Everyone on this page' }, ...circles.map(c => ({ value: c.id, label: `🔒 ${circleName(c)}` }))];
    const form = mountFieldEditor(body, {
      agent, submitLabel: existing ? 'Save changes' : 'Remember it',
      context: values => ({ app: 'knowledge memory', existingTags: data.tags.map(t => t.name).slice(0, 30), draft: values }),
      value: startValue,
      draft: { load: () => (existing ? null : readDraft(draftKey, null)), save: values => { if (!existing) writeDraft(draftKey, values); } },
      cancel: { label: 'Cancel', run: () => editor.close() },
      fields: [
        { name: 'title', label: 'Title', required: true, maxlength: 240, placeholder: 'What should be remembered?', requiredMessage: 'Give it a title so you can find it again.',
          suggest: [localSuggestions(() => [...allItems.values()], { pick: m => m.title })] },
        { name: 'body', label: 'Details', type: 'multiline', required: true, maxlength: 16384, placeholder: 'The facts, the decision, the steps, the link…', requiredMessage: 'Add a few words. Search finds memories by what they say.' },
        { name: 'tags', label: 'Tags', type: 'tags', options: data.tags.map(t => t.name), help: 'Tags group related memories. Tap one on any memory to see the rest.' },
        ...(params.topic === 'memory' ? [{ name: 'who', label: 'Who can read the details', type: 'choice', options: whoOptions(), agent: false, help: 'Titles and tags are visible to everyone on the page. Details shared with a private circle are sealed so only its people can open them.' }] : []),
      ],
      async onSubmit(values) {
        const requireCurrentScope = () => {
          if (!viewReady || scopeAtOpen !== scopeRevision || topic !== params.topic || (topic === 'personal' && !canReadPersonal)) {
            throw Object.assign(Error('scope unavailable'), { userMessage: 'This scope changed or is no longer available. Your draft is still saved here.' });
          }
        };
        requireCurrentScope();
        if (!canWrite) throw Object.assign(Error('read-only'), { userMessage: 'This browser can’t add memories yet. Ask the owner for access.' });
        const title = values.title.trim(), text = values.body.trim(), tags = (values.tags ?? []).map(t => String(t).trim().toLowerCase().replace(/^#/, '')).filter(Boolean);
        const memoryId = existing?.id ?? `${slug(title)}-${crypto.randomUUID().slice(0, 6)}`;
        let stored = text;
        if (values.who) {
          try { stored = await sealForGroup(session, values.who, text); }
          catch (error) { throw Object.assign(error, { userMessage: 'Couldn’t seal it to that circle. Your text is still here.' }); }
        }
        requireCurrentScope();
        if (values.who) opened.set(stored, text);
        // The first memory sets up the search index (full-text and vector tables) in the same breath.
        if (!data.initialized) await run('initialize', topic === 'personal' ? { topic } : null, { quiet: true });
        requireCurrentScope();
        const ok = await run('upsertMemory', { topic, id: memoryId, title, body: stored, tags });
        if (!ok) throw Object.assign(Error('not saved'), { userMessage: 'Couldn’t save that. Your text is still here; try again.' });
        writeDraft(draftKey, null);
        const previous = existing ? { title: existing.title, body: existing.body, tags: existing.tags } : null;
        toast(existing ? 'Saved' : 'Remembered', { undo: () => void (previous ? run('upsertMemory', { topic, id: memoryId, ...previous }) : run('deleteMemory', { topic, id: memoryId })) });
        history.replaceState(null, '', detail.href(memoryId));
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      },
    });
    form.element?.setAttribute?.('id', 'mem-form');
    // A new private circle, picked from the people on this page: nobody types a key.
    if (params.topic === 'memory' && canWrite) (form.element.querySelector('.ds-form-actions') ?? form.element).before(newCircle(form));
    return () => form.destroy?.();
  },
});
let pendingStarter = null;
function startFrom(starter) { writeDraft(`edit:${params.topic}:new`, null); pendingStarter = { title: starter.title, body: starter.body, tags: starter.tags }; editor.open('new'); }
function newCircle(form) {
  const people = members.filter(m => m.publicKey && m.publicKey.toLowerCase() !== me && m.subject !== 'agent');
  const picks = new Set();
  const create = el('button.ds-btn.sm', { type: 'button', disabled: true }, icon('shield'), 'Create circle');
  const box = el('div.circle-box', el('p', people.length ? 'Pick who else can read memories you share with this circle. You can add people later.' : 'Only you are on this page so far. Invite people under Devices & access, then make a circle with them.'));
  if (people.length) {
    box.append(el('ul.people', people.map(m => {
      const key = m.publicKey.toLowerCase();
      return el('li', el('label', el('input.ds-check', { type: 'checkbox', onchange: e => { e.target.checked ? picks.add(key) : picks.delete(key); create.disabled = !picks.size; } }), identityChip(key)));
    })), el('div', create));
  }
  create.addEventListener('click', async () => {
    create.disabled = true; create.lastChild.textContent = 'Creating…';
    try {
      const id = await createPrivateGroup(session, { members: [...picks] });
      await refreshCircles();
      // Re-open the form with the new circle chosen, keeping everything typed so far.
      pendingStarter = { ...form.values, who: id };
      editor.refresh();
      toast('Circle created. Memories you share with it stay sealed to its people.');
    } catch (error) { create.disabled = false; create.lastChild.textContent = 'Create circle'; toast(`Couldn’t create the circle: ${error.message ?? error}`, { tone: 'danger' }); }
  });
  return el('details', { id: 'new-circle' }, el('summary', '🔒 Make a private circle'), box);
}

// ───────────────────────────────────────── system sheets
const SYSTEM = {
  devices: ['Devices & access', 'Who can open this memory, and on which devices.'],
  forks: ['Versions & forks', 'Try changes on a copy, then bring them back.'],
  search: ['How search works', 'Everything runs inside this page, on your device.'],
};
let autoOpenedDevices = false;
const system = mountSheet({
  onClose(id) { if (id === 'devices') autoOpenedDevices = false; },
  path: '/system', title: id => SYSTEM[id]?.[0] ?? 'Not found',
  render(id, body, sheet) {
    if (!SYSTEM[id]) { body.append(emptyState({ icon: 'search', title: 'Nothing here', body: 'This link points to a part of the app that doesn’t exist.' })); return; }
    sheet.setSubtitle(SYSTEM[id][1]);
    if (id === 'search') {
      body.append(
        el('div.sheet-section', el('h3', 'Exact words'), el('p', { style: 'margin:0' }, 'A full-text index finds memories that contain what you typed, ranked so the best fits come first.')),
        el('div.sheet-section', el('h3', 'Similar meaning'), el('p', { style: 'margin:0' }, 'Each memory also gets a small “meaning fingerprint”. Searching compares fingerprints, so “flat tyre” can find “puncture”. A connected agent can upgrade the fingerprints for better matches.')),
        el('div.sheet-section', el('h3', 'Private by design'), el('p', { style: 'margin:0' }, 'The index lives in the same encrypted database as your memories and syncs between your devices. Searching sends nothing anywhere.')));
      return;
    }
    const node = $(`#${id}`);
    body.append(node);
    return () => $('#parking')?.append(node);
  },
});

// ───────────────────────────────────────── rendering
function clearView({ denied = false } = {}) {
  // Invalidates delayed queries/unsealing and removes prior-scope plaintext from
  // lists, deep-link caches and open sheets. Saved drafts remain scope-specific.
  scopeRevision++; searchRevision++;
  viewReady = false; lastSnapshot = null; pendingStarter = null;
  data = { initialized: false, items: [], tags: [], total: 0 };
  allItems.clear(); opened.clear(); renderTags();
  shell.setSubtitle(denied ? 'Not shared with this device' : 'Opening memories…');
  collection.setItems([]);
  if (denied) {
    collection.element.querySelector('.ds-empty')?.replaceWith(emptyState({ icon: 'shield', title: 'Just-me memories stay on the owner’s devices',
      body: 'They’re encrypted for the page owner only. Agents and other people can’t read them, and neither can this browser.' }));
  } else collection.setLoading(true);
  newButton.disabled = true;
  detail.refresh?.(); editor.refresh?.();
  renderScope();
}
function render(snapshot) {
  if (!snapshot.value) { clearView(); return; }
  if (params.topic === 'personal' && !canReadPersonal) { clearView({ denied: true }); return; }
  const becameReady = !viewReady;
  viewReady = true;
  lastSnapshot = snapshot;
  data = snapshot.value;
  for (const item of data.items) allItems.set(item.id, item);
  void openSealed(data.items.map(item => item.body)).then(changed => { if (changed && lastSnapshot === snapshot) render(snapshot); });
  if (!snapshot.stale) viewError.hidden = true;
  const sync = syncState(syncStatus, { stale: snapshot.stale === true });
  const zero = zeroRecordState(reads?.historyFor(snapshot) ?? null, { empty: 'Nothing remembered yet' });
  const waitingForRead = data.items.length === 0 && zero.kind !== 'empty';
  const counted = data.total === 0 && waitingForRead ? zero.text : data.initialized ? `${data.total} ${data.total === 1 ? 'memory' : 'memories'}` : 'Nothing remembered yet';
  shell.setSubtitle(sync.text ? `${counted} · ${sync.text}` : counted);
  $('#summary').dataset.sync = sync.kind;
  renderTags();
  if (waitingForRead) {
    collection.setItems([]);
    collection.element.querySelector('.ds-empty')?.replaceWith(emptyState({ icon: zero.kind === 'unknown' ? 'offline' : 'cloud', title: zero.kind === 'joining' ? 'Waiting to join' : zero.kind === 'unknown' ? 'Offline for now' : 'Fetching memories…', body: zero.text }));
  } else collection.setItems(data.items);
  renderScope();
  detail.refresh?.();
  if (becameReady) editor.refresh?.();
}
function renderTags() {
  tagRow.replaceChildren(...(data.tags.length ? [chip('All tags', { pressed: !params.tag, onClick: () => setTag('') }),
    ...data.tags.slice(0, 24).map(t => chip(`#${t.name}`, { pressed: params.tag === t.name, count: t.count, onClick: () => setTag(params.tag === t.name ? '' : t.name) }))] : []));
  tagRow.hidden = !data.tags.length;
}
function setTag(tag) { params.tag = tag; renderTags(); void refreshSearch(); }
function renderScope() {
  for (const input of scope.querySelectorAll('input')) input.checked = input.value === params.topic;
  newButton.disabled = !viewReady || !canWrite || (params.topic === 'personal' && !canReadPersonal);
  if (!session) { scopeWho.replaceChildren(); return; }
  const topic = params.topic, scopeAtRead = scopeRevision, accessAtRead = accessRevision;
  try {
    const vis = session.groups?.visibility?.(topic);
    void Promise.resolve(vis).then(value => {
      if (topic !== params.topic || scopeAtRead !== scopeRevision || accessAtRead !== accessRevision) return;
      scopeWho.replaceChildren(icon(topic === 'personal' ? 'shield' : 'user'), el('span', value ? `${visibilityLabel(value)} can read these` : topic === 'personal' ? 'Only you can read these' : 'Everyone on this page can read these'));
    }).catch(() => {});
  } catch { /* visibility unavailable */ }
}
function renderConnection() {
  let text = '', tone = null;
  if (openError) { text = `Couldn’t open your memory: ${openError}. Nothing is lost; try again.`; tone = 'danger'; }
  else if (retryNotice) { text = retryNotice; tone = 'warn'; }
  else if (session && !canWrite) { text = 'You can search and read this memory, but this browser can’t add to it yet.'; tone = 'info'; }
  connectionStatus.textContent = text;
  connectionStatus.dataset.ready = session && !openError ? (canWrite ? 'author' : 'read') : '';
  connectionBanner.hidden = !tone; connectionBanner.dataset.tone = tone ?? ''; reconnect.hidden = !openError;
}

// ───────────────────────────────────────── data
async function openSealed(bodies) {
  const scopeAtRead = scopeRevision;
  const pending = [...new Set(bodies)].filter(body => isSealedCell(body) && !opened.has(body));
  if (!pending.length || !session) return false;
  const rows = await unsealRows(session, pending.map(body => ({ body }))).catch(() => pending.map(() => ({ body: null })));
  if (scopeAtRead !== scopeRevision || !viewReady) return false;
  pending.forEach((body, i) => opened.set(body, typeof rows[i]?.body === 'string' ? rows[i].body : null));
  return true;
}
async function refreshCircles() {
  if (!session) return;
  const ids = await listPrivateGroups(session).catch(() => []);
  circles = await Promise.all(ids.map(async id => {
    const state = await Promise.resolve(session.groups?.get?.(id, { registry: PRIVATE_GROUPS_TOPIC })).catch(() => null);
    return { id, members: [...new Set((state?.members ?? []).map(k => String(k).toLowerCase()))] };
  }));
}
async function refreshAccess() {
  if (!session) return;
  const ticket = ++accessRevision;
  const adm = await session.extensions.call('admission.state', []).catch(() => null);
  const vis = await Promise.resolve(session.groups?.visibility?.('personal')).catch(() => null);
  if (ticket !== accessRevision) return;
  const previouslyPersonal = canReadPersonal;
  canWrite = adm ? adm.canWrite !== false : true;
  members = Array.isArray(adm?.members) ? adm.members : members;
  canReadPersonal = vis?.canRead === true;
  if (params.topic === 'personal' && previouslyPersonal !== canReadPersonal) {
    clearView({ denied: !canReadPersonal });
    if (canReadPersonal) void refreshSearch();
  }
  renderScope(); renderConnection();
}
async function refreshSearch() {
  if (!session) return;
  if (params.topic === 'personal' && !canReadPersonal) {
    viewError.hidden = true; clearView({ denied: true });
    return;
  }
  const ticket = ++searchRevision, scopeAtRead = scopeRevision, queryParams = { ...params, limit: 60 };
  let view;
  try {
    view = await reads.readView();
    const value = await deriveKnowledge(view, queryParams);
    if (ticket === searchRevision && scopeAtRead === scopeRevision) render({ revision: view.revision, value });
  } catch (error) { if (ticket === searchRevision && scopeAtRead === scopeRevision) showViewError(error); }
  finally { await view?.release(); }
}
function showViewError(error) {
  viewError.hidden = false;
  viewError.replaceChildren(icon('alert'), el('p', 'Couldn’t refresh your memories. What you see may be out of date; you can keep writing.', el('small', error.message ?? String(error))),
    el('button.ds-btn.sm.secondary', { type: 'button', onclick: () => void refreshSearch() }, icon('refresh'), 'Try again'));
}
async function run(name, input, { quiet = false } = {}) {
  if (!session) return false;
  try {
    const { topic = 'memory', ...args } = input ?? {};
    const op = await session.command(knowledgeCommandName(name, topic), input === null ? null : args, { operationId: crypto.randomUUID() });
    const inspected = await op.inspect();
    if (inspected.materialized?.outcome === 'rejected' && !quiet) {
      toast(inspected.materialized.rejectionCode === 'RLS_DENIED' || /RLS/.test(inspected.materialized.rejectionCode ?? '') ? 'Only the person who wrote it (or someone they allowed) can change that.' : 'That change didn’t go through. Nothing was lost.', { tone: 'danger' });
      return false;
    }
    await refreshSearch();
    return true;
  } catch (error) {
    if (!quiet) toast(`Couldn’t save: ${error.message ?? error}`, { tone: 'danger' });
    return false;
  }
}

// Stale-while-revalidate first paint: this device's last snapshot, before the Worker opens.
void persistedSnapshot(viewKey, profileId).then(saved => { if (saved && !live?.snapshot && params.topic === 'memory') try { render(saved); } catch { /* repainted by the live view */ } });

try {
  attachment = await openBrowserOwner({
    workerUrl: new URL('./worker.mjs', import.meta.url), profileId, applicationId: configuration.applicationId, configuration,
    context: { viewId }, timeoutMs: 30_000,
    // Transient failures (host unreachable, 429, 5xx, timeouts) retry by themselves.
    onRetry: ({ delayMs }) => { retryNotice = `Can’t reach the server. Trying again in ${Math.ceil(delayMs / 1000)} s.`; renderConnection(); },
  });
  retryNotice = '';
  session = attachment.session; me = session.identity.publicKey;
  reads = currentSnapshotReads(session);
  setIdentityResolver(key => {
    if (key === me) return { name: 'You' };
    const m = members.find(x => x.publicKey?.toLowerCase() === key);
    return m ? { name: nameOf(key) === 'Someone' ? undefined : nameOf(key), kind: m.subject === 'agent' ? 'agent' : 'person' } : null;
  });
  syncStatus = session.status ?? null;
  // Lets the runtime observe this device's admission (confirmed-removal wipe) and host delivery (durable storage).
  window.tendril?.transport?.install(session);
  shell.bindSession(session, { stale: () => lastSnapshot?.stale === true });
  agent = createAgentSuggestions(session);
  govBanner = mountGovernanceBanner({ root: governance, session });
  hostedMcp = enableHostedMcp(/** @type {any} */ ({ session, label: 'Knowledge & AI memory' }));
  devices = mountDevices({ root: $('#devices'), session, configuration, onAttention: () => { if (!document.querySelector('dialog[open] #devices')) { autoOpenedDevices = true; system.open('devices'); } },
    onAttentionEnd: () => { if (autoOpenedDevices && document.querySelector('dialog[open] #devices')) { autoOpenedDevices = false; system.close(); } } });
  pageForks = mountPageForks({ root: $('#forks'), session, configuration });
  session.onStatus?.(status => {
    const changed = syncState(status).kind !== syncState(syncStatus).kind || (status.extensions?.history ?? null) !== (syncStatus?.extensions?.history ?? null);
    syncStatus = status;
    const historyChanged = reads.updateHistory(status.extensions?.history ?? null);
    if (historyChanged && status.extensions?.history === 'current' && live) void reads.refresh(live).then(() => { if (lastSnapshot) render(lastSnapshot); }).catch(() => {});
    void refreshAccess();
    if ((changed || historyChanged) && lastSnapshot) render(lastSnapshot);
  });
  // The first result renders as soon as the session can read it; nothing here waits for admission.
  live = createLiveView(reads, view => deriveKnowledge(view, { topic: 'memory', query: '', tag: '', mode: 'hybrid', limit: 60 }), {
    persistKey: viewKey, storage: liveViewStorage(profileId), onError: showViewError,
  });
  live.subscribe(snapshot => { if (params.topic === 'memory' && !params.query && !params.tag && params.mode === 'hybrid') render(snapshot); else void refreshSearch(); });
  await refreshAccess();
  await refreshCircles();
  renderConnection();
  // Keys for circles this device was added to arrive with replication.
  offChange = session.onChange?.(() => { opened.forEach((value, key) => { if (value === null) opened.delete(key); }); void refreshAccess(); void refreshCircles(); });
} catch (error) {
  openError = error.message ?? String(error); renderConnection();
  collection.setError({ title: 'Couldn’t open your memory', detail: 'Nothing is lost. This is usually a hiccup; try again.', retry: () => location.reload() });
}
let shutDown = false;
function shutdown() { if (shutDown) return; shutDown = true; offChange?.(); live?.close(); devices?.close(); pageForks?.close(); govBanner?.destroy(); hostedMcp?.close(); agent?.destroy?.(); void attachment?.detach().catch(() => {}); }
window.addEventListener('pagehide', event => { if (!event.persisted) shutdown(); });
// A removal wipe (or "Sign out and remove") replaces this document: stop every view and listener first.
window.tendril?.local?.onClose?.(shutdown);
