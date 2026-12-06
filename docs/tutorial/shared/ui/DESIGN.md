# Design foundation (`@tendriller/kit/ui/design`)

Every template and shared component is built on `shared/ui/design.mjs`. It is vanilla DOM: no framework, no `innerHTML` with data, and it tree-shakes (a page importing only `badge` ships about 1.6 KB). Open `shared/ui/showcase.html` over local HTTP to see every primitive in one living gallery (a shared pantry). It has a theme toggle, a phone frame, loading, empty and error states, and a simulated agent. `scripts/test/browser/design-foundation.test.mjs` drives the same gallery.

The bar: **every part is lovingly hand-crafted. For every component, ask what would make it delightful.**

## Principles: five anti-patterns and their remedies

| Don't | Do |
| --- | --- |
| Things that should open in more detail don't, and there's no way to find more. | Every record is a link to its own URL. `mountCollection` plus `mountSheet` give click-through, deep links, Back and keyboard. Use `whatsThis()` to explain a concept. |
| Bare forms. | `mountFieldEditor` with a real control per type: segmented choice, stepper with a unit, date quick chips, a switch, tags. Inline validation in a kind voice. |
| No suggestions or prefill. | Feed each text field local suggestions with `localSuggestions(existing records, { recent })`. Add `createAgentSuggestions(session).provider()` so the connected agent can suggest the rest. `prefill` offers a value but never imposes it. |
| Raw data on screen, or asking people to edit JSON, op IDs, hex keys or protocol facts. | `renderValue()` shows relative times, units, chips, identity chips and short copyable codes. Raw JSON lives only in the collapsed "Developer details". Nobody types an ID. |
| Empty space and dense text. | `emptyState()` gives one sentence, one next step and suggestion chips. Skeletons hold the layout while loading. Cards are compact, with generous rhythm and no paragraphs. |

## Start a page

```js
import { adoptDesign, mountAppShell, mountSheet, mountCollection, renderValue, toast } from '@tendriller/kit/ui/design';

adoptDesign(document);                       // accent comes from <meta name="theme-color">; light/dark automatic
const shell = mountAppShell(document.body, {
  icon: '🧺', title: 'Pantry', subtitle: 'Shared with Maya and Theo',
  menu: [                                    // system tools live here, out of the main view
    { section: 'This page' },
    { label: 'Devices & access', hint: 'Invite people, link devices', icon: 'devices', run: () => system.open('devices') },
    { label: 'Versions', icon: 'branch', run: () => system.open('branches') },
    { label: 'Use it offline', icon: 'download', run: () => system.open('install') },
    '-', { section: 'Behind the scenes' },
    { label: 'Diagnostics', icon: 'pulse', run: () => system.open('diagnostics') },
    { label: 'Developer details', icon: 'code', run: () => system.open('developer') },
  ],
});
shell.bindSession(session);                   // humane sync pill: Up to date / Syncing… / Offline · changes kept / …

const system = mountSheet({ path: '/system', title: id => titles[id], render(id, body) {
  // onAttention: bring the sheet forward when a device waits for approval or an admit/invite link is opened.
  if (id === 'devices') mountDevices({ root: body, session, pageUrl, storage, configuration, onAttention: () => system.open('devices') });
} });
```

## Collection + detail sheet

```js
const detail = mountSheet({
  path: '/notes',                            // #/notes/<id>, and #~<branch>/notes/<id> on confidential branches
  title: id => byId.get(id)?.title ?? 'Not found',
  render(id, body, sheet) {
    const note = byId.get(id);
    body.append(renderValue(note.fields, { labels: { dueAt: 'Due' } }));
    sheet.footer.append(el('button.ds-btn', { onclick: () => edit(note) }, 'Edit'));
    return () => {/* cleanup */};           // or { update(), destroy() }
  },
});
const list = mountCollection(shell.main, {
  items: null,                               // null shows skeletons until the first snapshot
  href: note => detail.href(note.id),
  toCard: note => ({ title: note.title, subtitle: note.preview, icon: '📝', tags: note.tags, at: note.updatedAt,
    badge: note.pinned ? { text: 'Pinned', tone: 'accent' } : null }),
  filters: [{ id: 'all', label: 'All' }, { id: 'mine', label: 'Mine', test: n => n.author === me }],
  sorts: [{ id: 'recent', label: 'Recently edited', compare: (a, b) => b.updatedAt - a.updatedAt }],
  noun: ['note', 'notes'],
  empty: { icon: '📝', title: 'No notes yet', body: 'Write the first one. It saves on this device right away.',
    action: { label: 'New note', icon: 'plus', run: () => editor.focus('title') },
    suggestions: [{ label: 'Meeting notes', run: () => start('Meeting notes') }] },
});
liveView.subscribe(snapshot => list.setItems(snapshot.value.notes));   // setLoading(), setError({ title, detail, retry })
```

The `render(id, body, sheet)` callback runs synchronously when invoked. Initial deep-link rendering is scheduled in a microtask after `mountSheet` returns, so the body may not be populated yet. **The first argument is the route ID string, not an element**: append to the second argument (`body`), or pass it as `root` to other helpers. A render exception shows a retryable panel error without blocking the rest of the app; the original error and callback signature go to runtime diagnostics (or the browser console if no runtime is installed).

The sheet is a side panel on desktop and a bottom sheet on phones. Back, Escape, the × button and a backdrop click all close it. Focus moves to its heading, stays inside the sheet, and returns to the card you opened it from. The sheet never drops a `#~<branch>` prefix.

## Fields, smart inputs, suggestions

```js
const agent = createAgentSuggestions(session);   // presence-aware; offline or no agent gives local suggestions only
const editor = mountFieldEditor(shell.main, {
  agent, layout: 'grid', submitLabel: 'Add note',
  fields: [
    { name: 'title', label: 'Title', required: true, suggest: [localSuggestions(() => notes, { pick: n => n.title, recent: recents.list })] },
    { name: 'kind', label: 'Kind', type: 'choice', options: ['Idea', 'Task', 'Meeting'] },      // ≤ 4 options: segmented
    { name: 'estimate', label: 'Estimate', type: 'number', unit: 'h', min: 0 },
    { name: 'due', label: 'Due', type: 'date' },                                               // Today / Tomorrow / In a week chips
    { name: 'tags', label: 'Tags', type: 'tags', options: knownTags },
    { name: 'body', label: 'Notes', type: 'multiline', help: 'Only people on this page can read it.' },
    { name: 'private', label: 'Only me', type: 'toggle' },
  ],
  draft: { load: () => store.draft('new-note'), save: v => store.setDraft('new-note', v) },   // createViewStore
  async onSubmit(values) { await session.command('addNote', values, { operationId }); toast('Note added', { undo }); },
});
// Or: mountFieldEditor(box, { schema: commandInputSchema }) — fieldsFromSchema() picks the controls.
```

`mountSmartInput(container, { label, providers, onSubmit, … })` is the building block for a composer or a one-off field. It autosizes, offers a listbox and ghost completion (Tab or → accepts), and shows suggestion chips. Its "✨ Suggest" button appears only while an agent is online. Agent results arrive as chips the person picks. **Nothing is ever applied without acceptance.**

### The agent suggestion convention (`tendriller.suggest/v1`)

The browser posts one `agentMessage` over the agent pipe: `channel: 'chat'`, `room: 'suggest'` (every agent inbox sees it; the chat UI's main room does not), and `to`/`toHandles` naming the chosen agent (a `suggest` capability ranks first, then the primary agent). `data` is `{"suggest":{"protocol":"tendriller.suggest/v1","field","label","kind":"text|choice|tags","want","partial","context","options?"}}`. `text` says the same thing in one readable sentence. The agent answers in one of three ways:

- **ephemeral (preferred, nothing durable):** `streamAgentReply(session, { messageAuthor, messageOperationId, text, done: true })`
- **durable:** `agentMessage` with `inReplyTo: { author, operationId }`, plus `data: '{"suggestions":[…]}'` or the same JSON in `text`
- **LLM agents:** `tendril session reply --to <id> '```json {"suggestions":[{"value":"…","why":"…"}]} ```'` (or `tendril hub reply`)

`suggestions: [{ value, label?, why? }]`, at most `want`. A request sends one durable message, so suggestions are only ever user-triggered. There's a 20 s timeout and every failure is silent. Full text: [APP_PATTERNS.md, "Agent suggestions"](../../../APP_PATTERNS.md#agent-suggestions-tendrillersuggestv1).

## API summary

| Group | Exports |
| --- | --- |
| Setup | `DESIGN_STYLE`, `adoptDesign(doc, { accent?, theme? })` → `{ setAccent, setTheme, theme, destroy }`, `accentPalette(hex)`, `contrastRatio(a, b)` |
| DOM | `el(spec, props?, ...children)` (`'button.ds-btn.secondary'`), `icon(name, { label? })`, `ICON_NAMES` |
| Shell | `mountAppShell(container, { icon, title, subtitle, menu, actions })` → `{ main, setSync, bindSession, setMenu, setTitle, setSubtitle, destroy }`, `syncPillState(status, { stale, online })`, `mountMenu(trigger, { items })` |
| Sheet | `mountSheet({ path, title, render, onClose })` → `{ href(id), open(id), close(), body, footer, setTitle, setSubtitle, refresh, destroy }` |
| Collection | `mountCollection(container, { items, href, toCard, search: { placeholder, fields, remote(query), emptyHint }, filters, sorts, layout, empty, noun })` → `{ toolbar, setItems, setQuery, setLoading, setError, setLayout, focusItem, destroy }`, `emptyState({...})`. With `search.remote` the page runs the search (FTS, vectors) and passes matches in relevance order to `setItems`. |
| Input | `mountSmartInput(container, {...})`, `localSuggestions(source, { pick, recent })`, `createRecents()`, `mountFieldEditor(container, {...})`, `fieldsFromSchema(schema)` |
| Agent | `createAgentSuggestions(session, { timeoutMs, prefer, presence })` → `{ available, agent, request, provider, subscribe, setPresence, destroy }`, `suggestionRequest()`, `parseSuggestionReply()`, `SUGGEST_PROTOCOL` |
| Values | `renderValue(value, { schema, labels, roster, hide })`, `PROTOCOL_KEYS`, `humanize`, `formatRelative`, `formatAbsolute`, `formatNumber`, `formatDuration`, `shortHash`, `identityHue` |
| Parts | `toast(msg, { undo, action, tone })`, `confirmInPlace(trigger, { message, confirmLabel })`, `timeAgo(date)`, `tickRelativeTimes()`, `badge(text, tone)`, `chip(label, { onClick, pressed, onRemove })`, `avatar(key)`, `identityChip(key, { name })`, `setIdentityResolver(fn)`, `hashChip(value)`, `copyButton(value)`, `skeleton({ lines, card })`, `mountProgressBar`, `mountProgressRing`, `whatsThis(text, { title })` |

Factories return elements. `mount*` functions return handles with `destroy()`. CSS classes are `ds-*` and tokens are `--ds-*`: `--ds-paper`, `--ds-surface(-2/-3)`, `--ds-ink`, `--ds-muted`, `--ds-faint`, `--ds-line`, `--ds-accent`, `--ds-highlight`, the `--ds-ok/warn/danger/info` tones, `--ds-r(-lg/-sm/-xs)` radii and `--ds-tap` (44px on phones). Use the classes in your own markup: `ds-btn` (`secondary`, `ghost`, `danger`, `cta`, `sm`, `round`), `ds-card`, `ds-input`, `ds-seg`, `ds-switch`, `ds-check`, `ds-chips`, `ds-section-head`, `ds-eyebrow`.

## Voice and copy

- Short, warm, second person. Write "Your changes are safe on this device", not "Local durability confirmed".
- No protocol jargon in the main view: no operations, materialization, admission, keys, hashes, peers or revisions. If a concept matters, give it one friendly sentence behind `whatsThis()`, not a paragraph.
- Name the next step on every state. Empty: what to add. Error: that work is safe, and a "Try again". Offline: "Offline · changes kept".
- Buttons are verbs ("Add to pantry", "Remove"). Confirmations ask in place ("Remove Oat milk?" / Remove / Keep), and destructive actions offer Undo in a toast.
- Validation is kind and specific ("Pick one to continue.", "Use 0 packs or more.").

## Where advanced and system tools go

- **Overflow ⋯ menu → sheet:** devices & access (`mountDevices`), branches (`mountPageBranches`), diagnostics (`mountDiagnosticsPanel`), install/offline, history admission, and developer details. Each opens a `mountSheet({ path: '/system' })` page, so it is deep-linkable but out of the way.
- **System panels ask in place, never with browser dialogs:** removing a device, denying, revoking an invite, letting a scanned device in and rolling back a release each show an inline question next to the button (`data-action="confirm-<action>"` on the yes button for scripts). Each panel leads with a plain-language summary ("Everything looks healthy", "Open: late offline edits always count", "2 of 3 contacts can let you back in") and keeps exact values (JSON reports, milliseconds, hashes) one disclosure away.
- **Developer details disclosure:** raw records, operation IDs and keys, always collapsed and at the bottom of a detail.
- **Never on the main view:** operation-ID inputs, `<pre>` status dumps, consent walls, raw JSON editors.
- Operation uncertainty belongs on the item it affects, in plain words with a retry ("Not saved yet · Try again"), not in a global "Operation facts" panel.

## Checklist before you ship a template

1. Every record opens a sheet with its own URL. Back closes it, and the URL works after a reload.
2. Every text field has local suggestions. Fields an agent could help with accept `agent`.
3. Empty, loading, error and offline each have a designed state with a next step.
4. Check 390px and 1280px in light and dark: no horizontal scroll, and text contrast ≥ 4.5:1 (the design test checks the gallery).
5. Keyboard: `/` searches, arrows move between cards, Enter opens, Escape closes, focus returns.
