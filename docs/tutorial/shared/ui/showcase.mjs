// A living gallery of @tendriller/kit/ui/design with realistic sample content: a shared
// household pantry. It runs without a connection: a tiny in-memory session stands in for the
// page session, and a simulated agent (@pantry-helper) answers ✨ Suggest requests using the
// suggestion convention. Query flags: ?theme=light|dark, ?state=loading|empty|error, ?agent=off.
import {
  adoptDesign, el, icon, badge, chip, avatar, identityChip, setIdentityResolver, copyButton, hashChip, skeleton, whatsThis,
  toast, confirmInPlace, timeAgo, mountProgressBar, mountProgressRing, mountAppShell, mountSheet, mountCollection, emptyState,
  mountSmartInput, mountFieldEditor, localSuggestions, createRecents, createAgentSuggestions, renderValue, syncPillState, parseSuggestionReply,
} from './design.mjs';
import { mountMetricCard, mountFeedListCard } from './dashboard.mjs';

/** @typedef {{ id: string, icon: string, name: string, place: string, amount: number, unit: string, expires: number | null, tags: string[], by: string, at: number, note: string }} Item */
/** @typedef {{ topic: string, payload: unknown, authorId: string, sessionId: string, sequence: number, issuedAtMs: number, expiresAtMs: number }} Frame */
/** @typedef {{ author: string, operationId?: string, [key: string]: unknown }} FeedRecord */
/** @typedef {{ to?: string[], data: string }} AgentMessage */

const params = new URL(location.href).searchParams;
const design = adoptDesign(document, { theme: /** @type {'auto' | 'light' | 'dark' | undefined} */ (params.get('theme') ?? undefined) });
const DAY = 864e5, now = Date.now();
const ME = 'a1'.repeat(1952), MAYA = '7c'.repeat(1952), THEO = 'e4'.repeat(1952), AGENT = '3f9b'.repeat(976);
/** @type {Record<string, import('./design.mjs').Identity>} */
const people = { [ME]: { name: 'Sam', you: true }, [MAYA]: { name: 'Maya' }, [THEO]: { name: 'Theo' }, [AGENT]: { name: '@pantry-helper', kind: 'agent' } };
setIdentityResolver(key => people[key] ?? null);

// ─────────────────────────────────────────────── sample data
/** @type {Item[]} */
let items = [
  { id: 'oat-milk', icon: '🥛', name: 'Oat milk', place: 'Fridge', amount: 2, unit: 'cartons', expires: now + 3 * DAY, tags: ['breakfast', 'coffee'], by: MAYA, at: now - 2 * 3600e3, note: 'The barista one froths best. Keeps a week once opened.' },
  { id: 'basmati', icon: '🍚', name: 'Basmati rice', place: 'Pantry', amount: 1.5, unit: 'kg', expires: now + 210 * DAY, tags: ['dinner'], by: THEO, at: now - 3 * DAY, note: '' },
  { id: 'gerald', icon: '🫙', name: 'Sourdough starter “Gerald”', place: 'Fridge', amount: 1, unit: 'jar', expires: null, tags: ['baking'], by: ME, at: now - 26 * 3600e3, note: 'Feed on Sundays: 50 g flour, 50 g water. He is eleven months old and very proud.' },
  { id: 'paprika', icon: '🌶️', name: 'Smoked paprika', place: 'Spice rack', amount: 1, unit: 'tin', expires: now + 400 * DAY, tags: ['spicy'], by: MAYA, at: now - 12 * DAY, note: '' },
  { id: 'dumplings', icon: '🥟', name: 'Pork & chive dumplings', place: 'Freezer', amount: 24, unit: 'pieces', expires: now + 60 * DAY, tags: ['dinner', 'quick'], by: THEO, at: now - 5 * DAY, note: 'Steam 8 minutes, or pan-fry from frozen.' },
  { id: 'maple', icon: '🍁', name: 'Maple syrup', place: 'Pantry', amount: 250, unit: 'ml', expires: now + 90 * DAY, tags: ['breakfast', 'baking'], by: ME, at: now - 40 * DAY, note: '' },
  { id: 'eggs', icon: '🥚', name: 'Free-range eggs', place: 'Fridge', amount: 4, unit: 'eggs', expires: now + 1 * DAY, tags: ['breakfast'], by: MAYA, at: now - 9 * DAY, note: '' },
];
const PLACES = ['Fridge', 'Pantry', 'Freezer', 'Spice rack'];
const soon = (/** @type {Item} */ item) => item.expires && item.expires - Date.now() < 4 * DAY;
const card = (/** @type {Item} */ item) => ({
  title: item.name, icon: item.icon,
  subtitle: `${item.amount} ${item.unit} · ${item.place}`,
  badge: soon(item) ? { text: 'Use soon', tone: 'warn' } : null,
  tags: item.tags, at: item.at,
});

// ─────────────────────────────────────────────── in-memory session + simulated agent
/** The agent requests the gallery's session has taken, kept for the browser tests (`window.gallery.requests`). */
/** @type {AgentMessage[]} */ const requests = [];
function createGallerySession() {
  /** @type {Set<{ topics: string[], push(frame: Frame): unknown }>} */ const subs = new Set();
  /** @type {Set<(current: unknown) => unknown>} */ const statusListeners = new Set();
  /** @type {Set<() => unknown>} */ const changeListeners = new Set();
  /** @type {Set<(entries: unknown[]) => unknown>} */ const presenceListeners = new Set();
  /** @type {{ device: string, online: boolean, topics: never[], links: never[], issuedAtMs: number, expiresAtMs: number, state: object } | null} */
  let agentEntry = null;
  let seq = 0;
  const status = { canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 1, pendingOperations: 0, materializationError: null, extensions: { history: 'current' } };
  const emit = (/** @type {string} */ topic, /** @type {unknown} */ payload, /** @type {string} */ authorId) => {
    const frame = { topic, payload, authorId, sessionId: 's-' + authorId.slice(0, 6), sequence: ++seq, issuedAtMs: Date.now(), expiresAtMs: Date.now() + 60_000 };
    for (const s of subs) if (s.topics.includes(topic)) s.push(frame);
  };
  const feed = { messages: [], activity: /** @type {FeedRecord[]} */ ([]), rooms: {}, receipts: {} };
  const session = {
    identity: { publicKey: ME }, status,
    onStatus(/** @type {(current: unknown) => unknown} */ fn) { statusListeners.add(fn); return () => statusListeners.delete(fn); },
    onChange(/** @type {() => unknown} */ fn) { changeListeners.add(fn); return () => changeListeners.delete(fn); },
    setStatus(/** @type {import('./design.mjs').SyncStatus} */ patch) { Object.assign(status, patch); for (const fn of statusListeners) fn(status); },
    async query(/** @type {string} */ name) { return { value: name === 'agentFeed' ? feed : null }; },
    /**
     * @param {string} name
     * @param {unknown} payload
     * @param {{ operationId: string }} options
     */
    async command(name, payload, { operationId }) {
      if (name !== 'agentMessage') throw Error('UNKNOWN_COMMAND');
      const input = /** @type {AgentMessage} */ (payload); // `agentMessage`, the one command here
      feed.activity.push({ author: ME, operationId, ...input });
      requests.push(input);
      if (agentOnline && input.to?.includes(AGENT)) answer(input, operationId);
      return { operationId, materialized: async () => ({ outcome: 'applied' }) };
    },
    // The page's presence (as a page session serves it): the simulated agent's device and its card
    presence: {
      available: true, self: ME, ttlMs: 30_000,
      async set() {}, section: () => null, fits: () => true, get: (/** @type {string} */ device) => (agentEntry?.device === device ? agentEntry : undefined),
      entries: () => (agentEntry ? [agentEntry] : []), online: () => (agentEntry?.online ? [agentEntry] : []),
      onChange(/** @type {(entries: unknown[]) => unknown} */ fn) { presenceListeners.add(fn); return () => presenceListeners.delete(fn); },
    },
    signals: {
      async send(/** @type {string} */ topic, /** @type {unknown} */ payload) { emit(topic, payload, ME); },
      /**
       * @param {{ topics?: string[], signal?: AbortSignal }} [options]
       * @returns {AsyncIterable<Frame>}
       */
      subscribe({ topics = [], signal } = {}) {
        /** @type {Frame[]} */ const queue = [];
        /** @type {((result: { value?: Frame, done: boolean }) => void)[]} */ const waiters = [];
        const sub = { topics, push: (/** @type {Frame} */ frame) => (waiters.length ? /** @type {(typeof waiters)[number]} */ (waiters.shift())({ value: frame, done: false }) : queue.push(frame)) };
        subs.add(sub);
        signal?.addEventListener('abort', () => { subs.delete(sub); for (const w of waiters.splice(0)) w({ done: true }); }, { once: true });
        return /** @type {AsyncIterable<Frame>} */ ({ [Symbol.asyncIterator]: () => ({ next: () => (queue.length ? Promise.resolve({ value: queue.shift(), done: false }) : signal?.aborted ? Promise.resolve({ done: true }) : new Promise(/** @param {(typeof waiters)[number]} r */ r => waiters.push(r))) }) });
      },
    },
  };
  // The simulated agent: what `tendril agent run` or an LLM agent would answer.
  let agentOnline = params.get('agent') !== 'off', replies = 0;
  const announce = () => {
    agentEntry = { device: AGENT, online: true, topics: [], links: [], issuedAtMs: Date.now(), expiresAtMs: Date.now() + 30_000,
      state: { agent: { handle: 'pantry-helper', bio: 'Knows what is in the pantry', capabilities: ['chat', 'suggest'], isPrimary: true,
        workers: [{ consumerId: 'pantry', role: 'agent', topics: ['chat'], state: agentOnline ? 'listening' : 'stopped', startedAtMs: now }] } } };
    for (const fn of presenceListeners) fn(session.presence.entries());
  };
  const answer = (/** @type {AgentMessage} */ input, /** @type {string} */ operationId) => {
    const { suggest } = JSON.parse(input.data);
    const name = String(suggest.context?.values?.name ?? suggest.context?.name ?? suggest.partial ?? '').toLowerCase();
    /** @type {Record<string, (() => string[]) | undefined>} */
    const picks = {
      name: () => (suggest.partial.toLowerCase().startsWith('oat') ? ['Oat milk (barista)', 'Rolled oats', 'Oat flour'] : ['Greek yoghurt', 'Cherry tomatoes', 'Sesame oil']),
      place: () => [/milk|egg|yog|cheese/.test(name) ? 'Fridge' : /frozen|dumpling|ice/.test(name) ? 'Freezer' : /spice|pepper|cumin|paprika/.test(name) ? 'Spice rack' : 'Pantry'],
      tags: () => (/milk|oat|egg/.test(name) ? ['breakfast', 'dairy-free', 'coffee'] : /rice|pasta|noodle/.test(name) ? ['dinner', 'staple', 'quick'] : ['snack', 'treat', 'weekend']),
      note: () => [/milk|oat/.test(name) ? 'Keeps 7–10 days once opened. Shake before pouring.' : 'Store somewhere cool and dry; reseal after opening.'],
      wish: () => ['Lemons', 'Fresh basil', 'Parmesan'],
    };
    const pickFor = picks[suggest.field] ?? (() => ['Something tasty']);
    const suggestions = pickFor().slice(0, suggest.want).map((/** @type {string} */ value) => ({ value, why: suggest.field === 'place' ? 'Where similar items usually live' : undefined }));
    const reply = '```json\n' + JSON.stringify({ suggestions }) + '\n```';
    // Alternate between the two reply paths a real agent may use.
    setTimeout(() => {
      if (replies++ % 2 === 0) emit('agent/stream', { messageAuthor: ME, messageOperationId: operationId, handle: 'pantry-helper', text: reply, done: true, atMs: Date.now() }, AGENT);
      else { feed.activity.push({ author: AGENT, operationId: crypto.randomUUID(), channel: 'chat', room: 'suggest', text: reply, inReplyTo: { author: ME, operationId } }); for (const fn of changeListeners) fn(); }
    }, 650);
  };
  const setAgent = (/** @type {boolean} */ on) => { agentOnline = on; announce(); };
  queueMicrotask(() => setAgent(agentOnline));
  return { session, setAgent, get agentOnline() { return agentOnline; } };
}
const fake = createGallerySession();
const session = fake.session;
Object.assign(window, { gallery: { requests, session, setAgent: fake.setAgent, parseSuggestionReply } });
// The stand-in serves the parts of a page session and its presence that suggestions use.
const agent = createAgentSuggestions(/** @type {import('./design.mjs').AgentSession} */ (/** @type {unknown} */ (session)));

// ─────────────────────────────────────────────── shell + system tools
const system = mountSheet({
  path: '/system', title: id => (/** @type {Record<string, string>} */ ({ devices: 'Devices & access', forks: 'Versions of this page', diagnostics: 'Diagnostics', install: 'Use it offline', developer: 'Developer details' })[id] ?? 'Settings'),
  render(id, body) {
    const copy = /** @type {Record<string, string[]>} */ ({
      devices: ['Who can open this pantry, and on which devices.', 'Templates mount mountDevices() here: invite someone, link your phone, remove a lost laptop.'],
      forks: ['Try changes without disturbing everyone else.', 'Templates mount mountPageForks() here.'],
      diagnostics: ['If something feels off, this is where to look.', 'Templates mount mountDiagnosticsPanel() here, collapsed by default.'],
      install: ['Add the pantry to your home screen; it works without a connection.', 'Templates offer the install prompt here.'],
      developer: ['Protocol facts for the curious: operation IDs, keys, raw records.', 'Raw values belong here and nowhere else.'],
    })[id] ?? ['', ''];
    body.append(el('p', { style: 'margin-top:0;font-size:1.05rem' }, copy[0]), el('p.ds-muted', copy[1]));
    if (id === 'developer') body.append(renderValue({ page: 'pantry', applicationId: 'c'.repeat(64), publicKey: ME, operationId: 'op-8f2c1e' }, { hide: null }));
  },
});
const shell = mountAppShell(document.body, {
  icon: '🧺', title: 'Pantry', subtitle: 'Shared with Maya and Theo',
  menu: [
    { section: 'This page' },
    { label: 'Devices & access', hint: 'Invite people, link devices', icon: 'devices', run: () => system.open('devices') },
    { label: 'Versions', hint: 'Branches and drafts', icon: 'branch', run: () => system.open('forks') },
    { label: 'Use it offline', icon: 'download', run: () => system.open('install') },
    '-',
    { section: 'Behind the scenes' },
    { label: 'Diagnostics', icon: 'pulse', run: () => system.open('diagnostics') },
    { label: 'Developer details', icon: 'code', run: () => system.open('developer') },
  ],
});
shell.bindSession(session);
const main = shell.main;
const section = (/** @type {string} */ title, /** @type {string | null} */ description, /** @type {import('./foundation.mjs').Child[]} */ ...children) => el('section.ds-card', el('div.ds-section-head', el('div', el('h2', title), description ? el('p', description) : null)), ...children);

// ─────────────────────────────────────────────── hero + gallery controls
const seg = (/** @type {string} */ name, /** @type {[value: string, label: string][]} */ options, /** @type {string} */ value, /** @type {(value: string) => unknown} */ onChange) => el('div.ds-seg', { role: 'radiogroup', 'aria-label': name }, options.map(([v, label]) => {
  const input = el('input', { type: 'radio', name, value: v, checked: v === value });
  input.addEventListener('change', () => onChange(v));
  return el('label', input, label);
}));
const switchControl = (/** @type {string} */ label, /** @type {boolean} */ checked, /** @type {(checked: boolean) => unknown} */ onChange) => {
  const input = el('input.ds-switch', { type: 'checkbox', role: 'switch', checked, 'aria-label': label });
  input.addEventListener('change', () => onChange(input.checked));
  return el('label.g-control', label, input);
};
/** @type {Record<string, import('./design.mjs').SyncStatus & { connectedPeers: number }>} */
const syncStatus = {
  current: { connectedPeers: 1, pendingOperations: 0, extensions: { history: 'current' } },
  syncing: { connectedPeers: 1, pendingOperations: 2, extensions: { history: 'current' } },
  offline: { connectedPeers: 0, pendingOperations: 1, extensions: { history: 'unknown' } },
  joining: { connectedPeers: 1, pendingOperations: 0, extensions: { history: 'awaiting-admission' } },
};
main.append(el('div.g-stack',
  el('section.ds-card.g-hero',
    el('span.ds-eyebrow', 'Tendriller design foundation'),
    el('h2', 'A pantry the whole house shares'),
    el('p', 'Every primitive in @tendriller/kit/ui/design, in one living page. Click a card, ask the helper for ideas, add something, then undo it.'),
    el('div.g-controls',
      el('span.g-control', 'Theme', seg('theme', [['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']], design.theme, v => design.setTheme(/** @type {'auto' | 'light' | 'dark'} */ (v)))),
      el('span.g-control', 'Sync', seg('sync', [['current', 'Up to date'], ['syncing', 'Syncing'], ['offline', 'Offline'], ['joining', 'Joining']], 'current', v => session.setStatus(syncStatus[v]))),
      switchControl('Helper online', fake.agentOnline, on => fake.setAgent(on)),
      switchControl('Phone frame', false, on => document.body.classList.toggle('g-phone', on))))),
);
const stack = /** @type {HTMLElement} */ (main.firstChild); // the stack appended just above

// ─────────────────────────────────────────────── collection + detail sheet
const detail = mountSheet({
  path: '/pantry', title: id => items.find(i => i.id === id)?.name ?? 'Not in the pantry',
  render(id, body, sheet) {
    const item = items.find(i => i.id === id);
    if (!item) { body.append(emptyState({ icon: 'search', title: 'This item is gone', body: 'Someone may have used it up. It is no longer in the pantry.' })); return; }
    sheet.setSubtitle(`${item.place} · added ${new Date(item.at).toLocaleDateString()}`);
    const view = () => {
      body.replaceChildren(
        el('div.g-detail-hero', el('span.g-big', { 'aria-hidden': 'true' }, item.icon), el('div', el('div.g-row', badge(item.place, 'accent', { dot: false }), soon(item) ? badge('Use soon', 'warn') : badge('Fresh', 'ok')),
          el('p', { style: 'margin:.35rem 0 0' }, item.note || 'No notes yet.'))),
        renderValue({ amount: item.amount, expires: item.expires, tags: item.tags, addedBy: item.by, addedAt: item.at, opened: Boolean(item.note), operationId: 'op-' + item.id },
          { schema: { properties: { amount: { title: 'How much', unit: item.unit }, expires: { title: 'Best before', format: 'date-time' }, addedBy: { title: 'Added by', format: 'identity' }, addedAt: { title: 'Added' } } } }));
      sheet.footer.replaceChildren(
        el('button.ds-btn', { type: 'button', onclick: edit }, icon('edit'), 'Edit'),
        el('button.ds-btn.ghost', { type: 'button', onclick: async (/** @type {MouseEvent} */ event) => {
          if (!await confirmInPlace(/** @type {HTMLElement} */ (event.currentTarget), { message: `Remove ${item.name}?`, confirmLabel: 'Remove' })) return;
          const index = items.indexOf(item); items = items.filter(i => i !== item); collection.setItems(items); sheet.close();
          toast(`${item.name} removed`, { undo: () => { items.splice(index, 0, item); collection.setItems([...items]); } });
        } }, icon('trash'), 'Remove'));
    };
    const edit = () => {
      body.replaceChildren(); sheet.footer.replaceChildren();
      mountFieldEditor(body, { fields: fields(), value: { ...item, expires: item.expires ? new Date(item.expires).toISOString().slice(0, 10) : '' }, agent, submitLabel: 'Save changes',
        cancel: { label: 'Cancel', run: view },
        onSubmit(values) { Object.assign(item, values, { expires: values.expires ? Date.parse(/** @type {string} */ (values.expires)) : null }); collection.setItems([...items]); view(); toast('Saved'); } });
    };
    view();
  },
});
const collection = mountCollection(el('div'), {
  items: params.get('state') === 'loading' ? null : params.get('state') === 'empty' ? [] : items,
  href: item => detail.href(item.id), toCard: card, noun: ['item', 'items'], search: { placeholder: 'Search the pantry', fields: item => [item.place, item.note] },
  filters: [{ id: 'all', label: 'Everything' }, { id: 'soon', label: 'Use soon', test: soon }, ...PLACES.map(p => ({ id: p, label: p, test: (/** @type {Item} */ i) => i.place === p }))],
  sorts: [{ id: 'recent', label: 'Recently added', compare: (a, b) => b.at - a.at }, { id: 'soon', label: 'Use soonest', compare: (a, b) => (a.expires ?? Infinity) - (b.expires ?? Infinity) }, { id: 'az', label: 'A to Z', compare: (a, b) => a.name.localeCompare(b.name) }],
  empty: { icon: '🧺', title: 'The pantry is empty', body: 'Add the first thing you have at home. Everyone you share with will see it.',
    action: { label: 'Add an item', icon: 'plus', run: () => addForm.focus('name') },
    suggestions: ['Eggs', 'Milk', 'Bread'].map(label => ({ label, run: () => { addForm.setValues({ name: label }); addForm.focus('name'); } })) },
});
if (params.get('state') === 'error') collection.setError({ title: 'The pantry didn’t load', detail: 'Your changes are safe on this device. We’ll keep trying in the background.', retry: () => collection.setItems(items) });
const stateSeg = seg('state', [['filled', 'Filled'], ['loading', 'Loading'], ['empty', 'Empty'], ['error', 'Error']], params.get('state') ?? 'filled', v => {
  if (v === 'filled') collection.setItems(items); else if (v === 'loading') collection.setLoading(true); else if (v === 'empty') collection.setItems([]);
  else collection.setError({ title: 'The pantry didn’t load', detail: 'Your changes are safe on this device. We’ll keep trying in the background.', retry: () => collection.setItems(items) });
});
const layoutSeg = seg('layout', [['cards', 'Cards'], ['list', 'List']], 'cards', v => collection.setLayout(/** @type {'cards' | 'list'} */ (v)));
const collectionCard = section('What’s at home', 'Search, filter and sort. Every card opens its own page, so you can share a link to it.');
/** @type {Element} */ (collectionCard.querySelector('.ds-section-head')).append(el('div.g-row', stateSeg, layoutSeg));
collectionCard.append(collection.element);
stack.append(collectionCard);

// ─────────────────────────────────────────────── smart field editor (add)
const recents = createRecents(['Lemons', 'Oat milk']);
/** @returns {import('./design.mjs').Field[]} */
function fields() {
  return [
    { name: 'name', label: 'What is it?', type: 'text', required: true, placeholder: 'e.g. Oat milk', help: 'Start typing — we’ll finish names you’ve used before. Press Tab to accept.',
      suggest: [localSuggestions(() => items, { pick: i => i.name, recent: recents.list })], requiredMessage: 'Give it a name so everyone can find it.' },
    { name: 'place', label: 'Where does it live?', type: 'choice', options: PLACES, required: true, agentWant: 1 },
    { name: 'amount', label: 'How much', type: 'number', unit: 'packs', min: 0, step: 1 },
    { name: 'expires', label: 'Best before', type: 'date', hint: 'We’ll nudge everyone a few days before.' },
    { name: 'tags', label: 'Tags', type: 'tags', options: [...new Set(items.flatMap(i => i.tags))], placeholder: 'breakfast, baking…' },
    { name: 'note', label: 'Notes', type: 'multiline', placeholder: 'Anything the next person should know?' },
    { name: 'remind', label: 'Remind me before it runs out', type: 'toggle', hint: 'A quiet nudge, never more than once a day.' },
  ];
}
const addCard = section('Add to the pantry', 'Fields prefill from what you have, and the helper can suggest the rest. Nothing is applied until you pick it.');
const addForm = mountFieldEditor(addCard, {
  fields: fields(), agent, layout: 'grid', submitLabel: 'Add to pantry', value: { amount: 1 },
  onSubmit(given) {
    const values = /** @type {{ name: string, place: string, amount?: number, expires?: string, tags?: string[], note?: string }} */ (given);
    const item = { id: crypto.randomUUID(), icon: '🛒', name: values.name, place: values.place, amount: values.amount ?? 1, unit: 'packs', expires: values.expires ? Date.parse(values.expires) : null,
      tags: values.tags ?? [], by: ME, at: Date.now(), note: values.note ?? '' };
    items = [item, ...items]; collection.setItems(items); recents.add(values.name);
    addForm.setValues({ name: '', note: '', tags: [] });
    toast(`${item.name} added`, { undo: () => { items = items.filter(i => i !== item); collection.setItems(items); }, action: { label: 'Open', run: () => detail.open(item.id) } });
  },
});
stack.append(addCard);

// ─────────────────────────────────────────────── composer with ghost completion
const shopping = el('div.g-shopping', { 'aria-live': 'polite' });
const shoppingEmpty = el('p.ds-hint', 'Nothing on the list yet. Try typing “Le” and press Tab.');
new MutationObserver(() => { shoppingEmpty.hidden = shopping.childElementCount > 0; }).observe(shopping, { childList: true });
const addToList = (/** @type {string} */ value) => {
  const v = value.trim(); if (!v) return;
  recents.add(v);
  const c = chip(v, { onRemove: () => c.remove() }); shopping.append(c); composer.setValue('');
};
const composerCard = section('Shopping list', 'A composer with ghost completion from what’s in the pantry and recent values. Press Enter to add.');
const composerBox = el('div.ds-composer');
const composer = mountSmartInput(composerBox, { id: 'shop', placeholder: 'Add to the shopping list…', field: 'wish', chips: 'empty', compact: true,
  providers: [localSuggestions(() => items, { pick: i => i.name, recent: recents.list }), agent.provider({ want: 3 })], onSubmit: addToList, onPick: s => addToList(s.value) });
composerBox.append(el('div.ds-composer-row', el('span.ds-hint', 'Tab accepts the grey completion'), el('button.ds-btn.sm', { type: 'button', onclick: () => addToList(composer.value) }, icon('send'), 'Add')));
composerCard.append(composerBox, el('div', { style: 'margin-top:.8rem' }, shoppingEmpty, shopping));
stack.append(composerCard);

// ─────────────────────────────────────────────── humane values
const order = {
  placedAt: new Date(now - 90 * 60e3).toISOString(), total: 46.8, weightKg: 7.25, delivered: false, items: ['Oat milk', 'Basmati rice', 'Lemons', 'Parmesan', 'Fresh basil'],
  placedBy: MAYA, receipt: '9f3c2a71b0e4d5c8a6f1e2d3c4b5a69788f1e2d3', delivery: { window: 'Today, 6–8 pm', courier: 'Cargo bike', contactless: true },
  operationId: 'op-2f8c91d4', $revision: 42,
};
const valuesCard = section('A restock order, for people', 'renderValue turns records into relative times, units, chips, identities and short copyable codes. Raw data only lives behind “Developer details”.',
  el('div.g-two', renderValue(order, { labels: { placedAt: 'Ordered', weightKg: 'Weight', placedBy: 'Ordered by', receipt: 'Receipt' },
    schema: { properties: { total: { format: 'currency', currency: 'EUR' }, weightKg: { unit: 'kg' } } } }),
  el('div.g-mini', el('h3', 'How it reads'), el('ul.g-list',
    el('li', el('span', 'Dates'), el('span.ds-muted', 'relative, exact on hover')), el('li', el('span', 'Keys & hashes'), el('span.ds-muted', 'short, coloured, click to copy')),
    el('li', el('span', 'People'), el('span.ds-muted', 'names and avatars')), el('li', el('span', 'Protocol facts'), el('span.ds-muted', 'out of sight'))))));
stack.append(valuesCard);

// ─────────────────────────────────────────────── feedback + small parts
const mini = (/** @type {string} */ title, /** @type {string | null} */ description, /** @type {import('./foundation.mjs').Child[]} */ ...children) => el('div.ds-card.g-mini', el('h3', title), description ? el('p', description) : null, ...children);
const progress = mountProgressBar(null, { value: .62, label: 'Weekly restock', detail: '5 of 8 items' });
const ring = mountProgressRing(null, { value: .62, label: 'Weekly restock' });
const clearBtn = el('button.ds-btn.secondary', { type: 'button' }, icon('trash'), 'Clear shopping list');
clearBtn.addEventListener('click', async () => {
  if (!shopping.childElementCount) { toast('The list is already empty', { icon: 'info' }); return; }
  if (!await confirmInPlace(clearBtn, { message: 'Clear the list?', confirmLabel: 'Clear' })) return;
  const removed = [...shopping.children]; shopping.replaceChildren();
  toast('Shopping list cleared', { undo: () => shopping.append(...removed) });
});
stack.append(section('Little things that make it feel right', null, el('div.g-grid',
  mini('Toasts', 'Short, kind, and with an Undo when something disappears.',
    el('div.g-row', el('button.ds-btn', { type: 'button', onclick: () => toast('Maple syrup archived', { undo: () => toast('Maple syrup is back', { icon: 'undo' }) }) }, 'Archive with undo'),
      el('button.ds-btn.secondary', { type: 'button', onclick: () => toast('Couldn’t reach Theo’s phone. We’ll retry.', { tone: 'danger' }) }, 'Show a problem'))),
  mini('Ask in place', 'No pop-up dialogs: the question appears right where you clicked.', clearBtn),
  mini('Progress', null, progress.element, el('div.g-row', ring.element, el('button.ds-btn.secondary.sm', { type: 'button', onclick: () => { const v = Math.random(); progress.update(v); ring.update(v); } }, icon('refresh'), 'Restock'))),
  mini('Status', null, el('div.g-row', badge('Fresh', 'ok'), badge('Use soon', 'warn'), badge('Expired', 'danger'), badge('Shared', 'info'), badge('Syncing', 'busy'), badge('Pantry', 'accent', { dot: false }))),
  mini('People', 'Names when we know them, a stable colour always.',
    el('div.g-row', identityChip(ME), identityChip(MAYA), identityChip(AGENT), identityChip('5d'.repeat(1952))),
    el('div.g-row', ...[ME, MAYA, THEO].map(k => avatar(k, { name: people[k].name, size: 'lg' })))),
  mini('Time', null, el('ul.g-list', ...[['Gerald fed', now - 50e3], ['Milk opened', now - 3 * 3600e3], ['Big shop', now - 6 * DAY], ['Eggs expire', now + DAY]].map(([l, t]) => el('li', el('span', l), timeAgo(t))))),
  mini('Copy & codes', null, el('div.g-row', copyButton('https://pantry.example/invite/7KQ2', { label: 'Copy invite link' }), hashChip('9f3c2a71b0e4d5c8a6f1e2d3c4b5a697'))),
  mini('What’s this?', 'Explain a concept in one friendly sentence instead of a paragraph.',
    el('div.g-row', el('span', 'Works offline'), whatsThis('Everything you change is saved on this device first, then shared when you’re back online.', { title: 'Works offline' }))),
  mini('Loading', 'Skeletons hold the shape of what’s coming.', skeleton({ card: true }), skeleton({ lines: 2 })),
  mini('Sync states', 'The header pill, in plain words.', el('ul.g-list', ...Object.entries(syncStatus).map(([k, s]) => el('li', el('span', syncPillState(s).label), el('span.ds-muted', k))))),
)));
// ─────────────────────────────────────────────── dashboard cards + Ask
// A page's runtime provides `window.tendril.chat`; the gallery stands one in so Ask has somewhere to go.
/** @type {{ tendril?: unknown }} */ (globalThis).tendril ??= { chat: { configure(/** @type {{ context?: { label: string } }} */ { context }) { if (context) toast(`Chat opened about “${context.label}”`, { icon: 'sparkle' }); return () => {}; }, open() {} } };
const cards = el('div.g-grid');
stack.append(section('Glanceable cards', 'Dashboard cards. “Ask” opens the page chat with the card attached, so the agent sees exactly what you were looking at.', cards));
const fridge = mountMetricCard(cards, { title: 'Fridge temperature', unit: '°C' });
fridge.update({ value: 3.8, delta: '-0.4', history: [4.6, 4.4, 4.5, 4.2, 4.1, 4.3, 4.0, 3.9, 4.1, 3.8] });
const spend = mountMetricCard(cards, { title: 'Spent this month', format: v => `€${v.toFixed(0)}` });
spend.update({ value: 212, delta: '+18%', tone: 'warn', detail: 'Above the usual €180', history: [40, 75, 96, 130, 151, 170, 212] });
const alerts = mountFeedListCard(cards, { title: 'Use soon' });
alerts.update([{ title: 'Greek yoghurt', detail: 'Best before tomorrow', badge: 'Soon', tone: 'warn' }, { title: 'Spinach', detail: 'Bought 5 days ago', badge: 'Check', tone: 'warn' }, { title: 'Coffee beans', detail: 'Two bags left', badge: 'OK', tone: 'ok' }]);
stack.append(el('footer.g-foot', 'A specimen with sample data. In a template, feed real query results and wire actions to your commands.'));
