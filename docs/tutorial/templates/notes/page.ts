import { describeAdmissionStatus, observeAdmission } from '@tendriller/kit/connection';
import type { mountDiagnosticsPanel, registerLifecycleFlush } from '@tendriller/kit/helpers/diagnostics-panel';
import { createOperationView } from '@tendriller/kit/helpers/operation-view';
import type { createMediaUrlCache } from '@tendriller/kit/helpers/lazy-media';
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import type { BrowserPageConfiguration } from '@tendriller/core/browser-owner';
import { createLiveView, createViewStore, createApplicationBackend } from '@chronolog/peer-session/browser';
import type { LogOperationInspection, LogReadView, ReactiveSession, ReactiveStatus } from '@chronolog/peer-session';
import type { RemoteLogOperation } from '@chronolog/peer-session/log-service';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { createSubmissionState } from '@tendriller/kit/helpers/submission-state';
import { currentSnapshotReads, liveViewKey, persistedSnapshot, savePersistedSnapshot, syncState, zeroRecordState } from '@tendriller/kit/helpers/persisted-view';
import type { Snapshot } from '@tendriller/kit/helpers/persisted-view';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import type { mountDevices } from '@tendriller/kit/helpers/devices-view';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { pageElement, untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import {
  adoptDesign, mountAppShell, mountSheet, mountCollection, mountSmartInput, createAgentSuggestions,
  emptyState, identityChip, setIdentityResolver, timeAgo, toast, confirmInPlace, whatsThis, badge, chip, el, icon,
} from '@tendriller/kit/ui/design';
import type { SuggestObject } from '@tendriller/kit/ui/design';
import { createNotesReader } from './reader.ts';
import type { Note } from './reader.ts';
import { preparePhotoSource } from './evidence.ts';
import type { PhotoSource } from './evidence.ts';
import { mountNameLine } from '@tendriller/kit/helpers/name-line';
import { bindSessionIdentity } from '@tendriller/kit/helpers/member-names';
import { rejectionFeedback } from '@tendriller/kit/helpers/access-feedback';
import { pageApiBase } from '@tendriller/kit/helpers/page-api';

// A shared notebook: write on any device, even offline. Every note opens on its own page (#/notes/<id>);
// saves that need attention wait in "Needs attention" with a retry of the exact original save; system tools
// (devices, versions, diagnostics) live behind the ⋯ menu.
type Inspection = LogOperationInspection;
type Attachment = Awaited<ReturnType<typeof openBrowserOwner>>;

interface NoteWrite {
  noteId: string;
  text: string;
  source?: PhotoSource;
  capturedRevision?: string;
}

/** One save's exact original intent, kept until it is known stored. */
type Intent =
  | { operationId: string; command: 'putNote' | 'addEvidence'; input: NoteWrite }
  | { operationId: string; command: 'deleteNote'; input: { noteId: string } };

/** What this tab knows of one intent's operation. `inspection` is undefined before the first look and null for none. */
interface IntentWatch {
  inspection: Inspection | null | undefined;
  error: unknown;
  /** Why sending it failed here. */
  failure: string | null;
  view: ReturnType<typeof createOperationView>;
}

interface NotesSnapshot extends Snapshot {
  value: unknown;
  revision?: { digest?: string };
}

const $ = (selector: string) => pageElement(selector);
adoptDesign(document);
let diagnosticsPanel: ReturnType<typeof mountDiagnosticsPanel> | undefined;
let diagnosticsLoading: Promise<ReturnType<typeof mountDiagnosticsPanel> | undefined> | null = null;
const diagnosticsPatch: Record<string, unknown> = {};
const diagnostics = {
  update(patch: Record<string, unknown>) {
    Object.assign(diagnosticsPatch, patch);
    diagnosticsPanel?.update(patch);
  },
};
function ensureDiagnostics() {
  if (diagnosticsPanel) return Promise.resolve(diagnosticsPanel);
  if (shutDown) return Promise.resolve(undefined);
  return (diagnosticsLoading ??= import('@tendriller/kit/helpers/diagnostics-panel').then(({ mountDiagnosticsPanel: mount }) => {
    if (shutDown) return undefined;
    diagnosticsPanel = mount($('#diagnostics-slot'), { appName: 'Shared notes' });
    if (Object.keys(diagnosticsPatch).length) diagnosticsPanel.update(diagnosticsPatch);
    return diagnosticsPanel;
  }).catch(() => { diagnosticsLoading = null; return undefined; }));
}
let telemetry: ReturnType<typeof import('@tendriller/kit/helpers/dev-telemetry').mountDevTelemetry> | undefined;
let unregisterFlush: ReturnType<typeof registerLifecycleFlush> | undefined;
// A 5xx, a dropped connection or a truncated body retries by itself with a notice; only a 404 is final.
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) }), profileId = browserProfileId(configuration.applicationId);
// Removed from this device while the configuration loaded: start nothing more.
await untilLocalOpen();
// This page's drafts and retained intents; every write is a no-op once a removal wipe starts.
const { storage, viewId, persistent } = openPageStorage({ profileId });
let persistence = persistent;
const local = createViewStore({ storage, applicationId: configuration.applicationId, profileId, viewId });
const viewKey = liveViewKey('notes');
const read = <T>(key: string, fallback: T): T => { try { return (local.readDraft(key) as T | null | undefined) ?? fallback; } catch { persistence = false; return fallback; } };
const save = (key: string, value: unknown) => { try { local.writeDraft(value, key); } catch { persistence = false; renderDraftHelp(); } };
// The open editor, unsent drafts by note, and every save's exact original intent (by operation ID).
let editor = read('editor', { id: crypto.randomUUID() as string, isNew: true });
let drafts = read<Record<string, string>>('drafts', {});
let intents = read<Record<string, Intent>>('intents', {});
// Saves sent from the composer whose exact draft clears once the save is stored (and only then, and only once).
let clearOnStore = new Set(read<string[]>('clear-on-store', []));
let attachment: Attachment | undefined;
let session: Attachment['session'] | undefined;
let live: ReturnType<typeof createLiveView> | undefined;
let devices: ReturnType<typeof mountDevices> | undefined;
let devicesLoading: Promise<ReturnType<typeof mountDevices> | undefined> | null = null;
let pageForks: ReturnType<typeof import('@tendriller/kit/helpers/forks-view').mountPageForks> | undefined;
let pageForksLoading: Promise<ReturnType<typeof import('@tendriller/kit/helpers/forks-view').mountPageForks> | undefined> | null = null;
let stopAdmission: ReturnType<typeof observeAdmission> | undefined;
let agent: ReturnType<typeof createAgentSuggestions> | undefined;
let media: ReturnType<typeof import('@tendriller/kit/media/panel').mountReviewedMedia> | undefined;
let mediaLoading: Promise<ReturnType<typeof import('@tendriller/kit/media/panel').mountReviewedMedia> | undefined> | null = null;
let mediaUrls: ReturnType<typeof createMediaUrlCache> | undefined;
let mediaUrlsLoading: Promise<ReturnType<typeof createMediaUrlCache> | undefined> | null = null;
function ensureMediaUrls() {
  if (mediaUrls) return Promise.resolve(mediaUrls);
  if (!session || shutDown) return Promise.resolve(undefined);
  const activeSession = session;
  return (mediaUrlsLoading ??= import('@tendriller/kit/helpers/lazy-media').then(({ createMediaUrlCache: make }) => {
    if (shutDown || !session || session !== activeSession) return undefined;
    mediaUrls = make(activeSession);
    return mediaUrls;
  }).catch(() => { mediaUrlsLoading = null; return undefined; }));
}
let hostedMcp: ReturnType<typeof import('@tendriller/kit/helpers/hosted-mcp').enableHostedMcp> | undefined;
let appRequests: ReturnType<typeof import('@tendriller/kit/helpers/signal-request').createSignalRequests> | undefined;
let me: ReturnType<typeof bindSessionIdentity> | null = null;
let notes: Note[] = [];
let lastSnapshot: NotesSnapshot | null = null;
let admissionState: Parameters<Parameters<typeof observeAdmission>[1]>[0] | null = null;
let lastStatus: Attachment['session']['status'] | null = null;
let openError: string | null = null;
let more = false, stale = false, hasSnapshot = false, retryNotice = '';
// `session.status.extensions.history`: only `current` may show the empty state (joining, syncing, unknown say why it is empty).
// Keep showing syncing until a settled snapshot was read after `history` reached `current`.
let reads: ReturnType<typeof currentSnapshotReads> | undefined;
let history: Attachment['session']['status']['extensions']['history'] | null = null;
let syncStatus: Attachment['session']['status'] | null = null;
let autoOpenedDevices = false;
// How many of the newest notes the list shows; "Show older notes" grows it a page at a time.
const NOTES_PAGE = 200;
let shown = NOTES_PAGE;
// Keep recent settled intents bounded; unresolved saves remain until explicitly dismissed.
const MAX_INTENTS = 8;

// ───────────────────────────────────────── shell
$('#boot')?.remove();
const shell = mountAppShell(document.body, {
  icon: '📝', title: document.title || 'Shared notes', subtitle: 'Opening…',
  menu: [
    { section: 'This notebook' },
    { label: 'Devices & access', hint: 'Invite people, add your phone', icon: 'devices', run: () => system.open('devices') },
    { label: 'Versions & forks', hint: 'Make your own copy', icon: 'branch', run: () => system.open('forks') },
    { label: 'Use it offline', hint: 'Keep the whole app on this device', icon: 'download', run: () => void saveOffline() },
    '-', { section: 'Behind the scenes' },
    { label: 'Diagnostics', hint: 'For when something feels off', icon: 'pulse', run: () => system.open('diagnostics') },
  ],
});
(shell.header.querySelector('.ds-apptitle p') as HTMLElement).id = 'count';
const layout = el('div.notes-layout'), side = el('div'), main = el('div.notes-main');
layout.append(side, main); shell.main.append(layout);

// Status banners only appear when there is something to do about them.
const connectionStatus = el('p', { id: 'connection-status', role: 'status' });
const reconnect = el('button.ds-btn.sm', { type: 'button', id: 'reconnect', hidden: true, onclick: () => { if (session) location.reload(); else void connect(); } }, icon('refresh'), 'Try again');
const accessButton = el('button.ds-btn.secondary.sm', { type: 'button', hidden: true, onclick: () => system.open('devices') }, 'Devices & access');
const connectionBanner = el('div.banner', { hidden: true, dataset: { tone: 'warn' } }, icon('alert'), connectionStatus, accessButton, reconnect);
const viewError = el('div.banner', { id: 'view-error', role: 'alert', hidden: true, dataset: { tone: 'warn' } });
main.append(connectionBanner, viewError);

// ───────────────────────────────────────── composer
const agentListeners = new Set<() => void>();
const agentProvider: SuggestObject = {
  manual: true,
  get available() { return agent?.available ?? false; },
  get label() { return agent?.agent?.handle ? '@' + agent.agent.handle : 'your agent'; },
  subscribe(fn) { agentListeners.add(fn); return () => agentListeners.delete(fn); },
  suggest(query, options) {
    return agent ? agent.provider({ kind: 'text', want: 3, context: { app: 'Shared notes', task: 'Suggest a clearer, complete version of this note, or a good next line. Keep the author’s voice.', recentTitles: notes.slice(-8).map(firstLine) } }).suggest(query, options) : [];
  },
};
const composer = el('section.ds-card.composer', { 'aria-label': 'Write a note' });
const form = el('form', { id: 'form', novalidate: true });
const note = mountSmartInput(form, {
  id: 'note', label: 'New note', required: true, multiline: true, maxlength: 2000,
  placeholder: 'What’s on your mind?\nThe first line becomes the title.', providers: [agentProvider], field: 'note',
  context: () => ({ editing: editor.isNew ? 'a new note' : 'an existing note' }),
  onInput: () => { retainEditor(); renderComposer(); },
  onSubmit: () => form.requestSubmit(),
});
const noteInput = note.input;
noteInput.setAttribute('aria-describedby', 'draft-help submission-status');
const heading = note.element.querySelector('.ds-field-label label') as HTMLElement; heading.id = 'editor-heading';
const STARTERS: Array<[string, string, () => string]> = [
  ['🛒', 'Shopping list', () => 'Shopping list\n• '],
  ['✅', 'To-do', () => 'To do\n☐ '],
  ['📅', 'Meeting notes', () => `Meeting · ${new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}\nWho: \nDecided: \nNext steps: `],
  ['💡', 'Idea', () => 'Idea: '],
];
const starters = el('div.starters', { 'aria-label': 'Start from' }, STARTERS.map(([emoji, label, text]) =>
  chip(`${emoji} ${label}`, { onClick: () => { note.setValue(text()); retainEditor(); renderComposer(); noteInput.focus(); noteInput.setSelectionRange(noteInput.value.length, noteInput.value.length); } })));
const draftHelp = el('p.composer-note', { id: 'draft-help', hidden: true, dataset: { tone: 'warn' } });
const submissionStatus = el('p.composer-note', { id: 'submission-status', role: 'status' });
const submit = el('button.ds-btn', { id: 'submit', type: 'submit', disabled: true }, icon('check'), el('span', 'Save note'));
const newNote = el('button.ds-btn.ghost.sm', { type: 'button', id: 'new', hidden: true, onclick: startNewNote }, icon('plus'), 'New note instead');
const photoButton = el('button.ds-btn.secondary.sm', { type: 'button', onclick: () => attach.open('photo'), title: 'Add a photo' }, '📷', el('span', 'Photo'));
const voiceButton = el('button.ds-btn.secondary.sm', { type: 'button', onclick: () => attach.open('voice'), title: 'Dictate' }, '🎙', el('span', 'Dictate'));
form.append(starters, el('div.composer-tools', photoButton, voiceButton, el('span.spacer'), submit), submissionStatus, draftHelp);
(note.element.querySelector('.ds-field-label') as HTMLElement).append(newNote);
// Someone writing here without joining (a guest of an open page) sees how its notes will show it,
// before the first one: by its name only if it keeps it, or anonymously
const guestName = el('div.composer-name', { hidden: true });
composer.append(form, guestName);
side.append(composer);
// Phones show a one-line composer until you use it. It folds back only once focus has left and any press is
// released, so nothing jumps under your finger mid-tap.
let pressing = false, foldLater = false;
const FULL_HINT = noteInput.placeholder, SHORT_HINT = FULL_HINT.split('\n')[0] ?? FULL_HINT;
const narrow = matchMedia('(max-width: 860px)');
const hint = () => { noteInput.placeholder = narrow.matches && !composer.classList.contains('open') ? SHORT_HINT : FULL_HINT; };
const fold = () => { foldLater = false; if (!composer.contains(document.activeElement) && !noteInput.value.trim() && editor.isNew) composer.classList.remove('open'); hint(); };
composer.addEventListener('focusin', () => { composer.classList.add('open'); hint(); });
narrow.addEventListener('change', hint); hint();
composer.addEventListener('focusout', () => { if (pressing) foldLater = true; else setTimeout(fold, 0); });
document.addEventListener('pointerdown', () => { pressing = true; }, true);
document.addEventListener('pointerup', () => { pressing = false; if (foldLater) setTimeout(fold, 0); }, true);

// ───────────────────────────────────────── needs attention (saves that did not land)
const outboxList = el('ul');
const outbox = el('section.ds-card.outbox', { id: 'outbox', hidden: true, 'aria-labelledby': 'outbox-title' },
  el('h2', { id: 'outbox-title' }, icon('alert'), 'Needs attention'), outboxList);
main.append(outbox);

// ───────────────────────────────────────── notebook
const notesBox = el('div', { id: 'notes' });
const emptyBox = el('div', { id: 'empty', hidden: true });
const older = el('button.ds-btn.secondary', { id: 'older', type: 'button', hidden: true, onclick: () => { shown += NOTES_PAGE; void live?.refresh().catch(showViewError); } }, 'Show older notes');
main.append(notesBox, emptyBox, older);
// A card's icon follows what the note is: its own leading emoji, a photo, a list, a meeting…
const NOTE_KINDS: Array<[RegExp, string]> = [[/^(shopping|groceries|grocery|buy)\b/i, '🛒'], [/^(to ?do|todo|tasks?)\b|☐/i, '✅'], [/^(meeting|call|1:1|standup)\b/i, '📅'], [/^idea\b/i, '💡'], [/\b(trip|travel|flight)\b/i, '🧳'], [/\b(recipe|cook|bake)\b/i, '🍳'], [/\b(password|wifi|wi-fi|code)\b/i, '🔑']];
function noteIcon(n: Note, title: string) {
  const lead = title.match(/^\p{Extended_Pictographic}/u)?.[0];
  if (lead) return lead;
  if (n.source) return '📷';
  return NOTE_KINDS.find(([re]) => re.test(title))?.[1] ?? '📝';
}
const firstLine = (n: { text: string }) => (n.text.split('\n').find(line => line.trim()) ?? '').trim();
const ts = (n: Note) => Number(n.authorTimestampMs) || 0;
const collection = mountCollection(notesBox, {
  items: null as Note[] | null, label: 'Notes', noun: ['note', 'notes'], pageSize: NOTES_PAGE, search: { placeholder: 'Search your notes' },
  href: n => detail.href(n.id), selected: () => detail.current,
  toCard: n => {
    const lines = n.text.split('\n').map(line => line.trim()).filter(Boolean);
    return { title: (lines[0] ?? 'Untitled').slice(0, 90), subtitle: lines.slice(1).join(' · ').slice(0, 160) || undefined,
      icon: noteIcon(n, lines[0] ?? ''), meta: identityChip(n.author), at: ts(n) || null };
  },
  filters: [
    { id: 'all', label: 'All' },
    { id: 'mine', label: 'Yours', test: n => Boolean(me?.isMe(n.author)) },
    { id: 'others', label: 'From others', test: n => !me?.isMe(n.author) },
  ],
  sorts: [
    { id: 'new', label: 'Newest first', compare: (a, b) => ts(b) - ts(a) || (a.id < b.id ? 1 : -1) },
    { id: 'old', label: 'Oldest first', compare: (a, b) => ts(a) - ts(b) || (a.id < b.id ? -1 : 1) },
    { id: 'az', label: 'A to Z', compare: (a, b) => firstLine(a).localeCompare(firstLine(b)) },
  ],
});

// ───────────────────────────────────────── a note, on its own page
const detail = mountSheet({
  path: '/notes', label: 'Note',
  title: id => { const n = notes.find(item => item.id === id); return n ? firstLine(n) || 'Untitled' : 'Note'; },
  render(id, body, sheet) {
    let receipt: ReturnType<typeof createOperationView> | null = null;
    let image: Promise<unknown> | undefined | null = null;
    let shown: string | undefined;
    const paint = () => {
      const n = notes.find(item => item.id === id);
      // Another note changing repaints nothing here: a repaint would drop a delete being confirmed
      const painted = n ? JSON.stringify([n.text, n.author, identityChip(n.author).textContent, ts(n), n.operationId, n.source ?? null]) : `none:${hasSnapshot}:${stale}`;
      if (painted === shown) return;
      shown = painted;
      receipt?.close(); receipt = null; body.replaceChildren(); sheet.footer.replaceChildren();
      if (!n) {
        sheet.setTitle('Note not here');
        body.append(el('p', { id: 'detail-text' }, !hasSnapshot
          ? 'Opening your notebook… this note will appear in a moment.'
          : `This note isn’t in ${stale ? 'the last copy on this device' : 'the notebook'} right now. It may have been deleted, or a change that affects it hasn’t reached this device yet.`));
        return;
      }
      sheet.setTitle(firstLine(n) || 'Untitled');
      body.append(el('div.note-meta', identityChip(n.author), timeAgo(ts(n)), n.source ? badge('Photo', 'info') : null));
      if (n.source) {
        const img = el('img', { alt: firstLine(n), style: 'width:100%;border-radius:14px;background:var(--ds-surface-2);min-height:8rem;object-fit:cover' });
        const frame = el('div.sheet-section', img);
        // Before the session is there (the sheet drawn from this device's saved copy) the frame waits:
        // `detail.refresh()` after connecting draws it again
        image = ensureMediaUrls().then(cache => cache?.resolve(n.source!.reference).then(url => { if (url) img.src = url; else frame.remove(); })).catch(() => frame.replaceChildren(el('p.status-line', 'The photo hasn’t reached this device yet. It loads when someone who has it is online.')));
        body.append(frame);
      }
      // The first line is the sheet's title; the body is everything after it.
      const rest = n.text.split('\n').slice(n.text.split('\n').findIndex(line => line.trim()) + 1).join('\n').trim();
      body.append(el('div.sheet-section', el('p.note-body', { id: 'detail-text', hidden: !rest }, rest || n.text)));
      // Where this note is: saved here, accepted by the page's signers, final for good. Only for notes this device can trace.
      const steps = el('ul.receipt', { id: 'receipt', dataset: { operationId: n.operationId ?? '' } });
      const section = el('div.sheet-section', { hidden: true }, el('h3', 'Where it is ', whatsThis('Notes save on your device first, then reach everyone else as their devices sync. You never have to wait for that to keep writing.', { title: 'Saving and syncing' })), steps);
      body.append(section);
      if (session && n.operationId) {
        receipt = createOperationView(session, { operationId: n.operationId, onError() {}, onChange({ inspection }) {
          section.hidden = !inspection;
          if (!inspection) return;
          steps.dataset.outcome = inspection.materialized?.outcome ?? '';
          steps.dataset.stored = String(Boolean(inspection.stored));
          steps.dataset.finalized = String(Boolean(inspection.finalized));
          // The page's signers (its owners' devices, or its host with host finality) accept each note
          // with anchors: accepted means every device will count it; final means nothing can come before it
          const accepted = Boolean(inspection.finalized) || inspection.status === 'accepted' || inspection.status === 'final';
          steps.dataset.status = inspection.status ?? '';
          const row = (key: string, done: boolean, text: string) => el('li', { dataset: { step: key, done: String(done) } }, el('span.dot', done ? '✓' : ''), el('span', text));
          steps.replaceChildren(
            row('stored', inspection.stored, inspection.stored ? 'Saved on this device' : 'Not saved on this device yet'),
            row('shared', accepted, accepted ? 'Accepted for everyone on this page' : 'Waiting for the page’s owners to accept it'),
            ...(inspection.finalized ? [row('final', true, 'Final')] : []),
            ...(inspection.excluded ? [el('li', { dataset: { step: 'excluded', done: 'false' } }, icon('alert'), el('span', 'This edit arrived too late to count. Your words are kept in Needs attention.'))] : []),
            ...(inspection.materialized?.outcome === 'rejected' ? [el('li', { dataset: { step: 'rejected', done: 'false' } }, icon('alert'), el('span', 'Another edit landed first.'))] : []));
        } });
      }
      const raw = el('pre');
      const dev = el('details.ds-dev', el('summary', icon('code'), 'Developer details'), raw);
      dev.addEventListener('toggle', () => { if (dev.open) raw.textContent = JSON.stringify({ noteId: n.id, author: n.author, authorTimestampMs: n.authorTimestampMs, operationId: n.operationId, opId: n.opId, source: n.source ?? null }, null, 2); });
      body.append(dev);
      const edit = el('button.ds-btn', { type: 'button', id: 'edit', onclick: () => startEditing(n) }, icon('edit'), 'Edit');
      const remove = el('button.ds-btn.ghost', { type: 'button', id: 'delete', disabled: !submission.snapshot.canSubmit }, icon('trash'), 'Delete');
      remove.addEventListener('click', async () => {
        if (!await confirmInPlace(remove, { message: 'Delete this note for everyone?', confirmLabel: 'Delete' })) return;
        const before = { ...n };
        sheet.close();
        const stored = await submitIntent({ operationId: crypto.randomUUID(), command: 'deleteNote', input: { noteId: before.id } });
        if (!stored) return;
        toast('Note deleted', { undo: () => void submitIntent({ operationId: crypto.randomUUID(), command: before.source ? 'addEvidence' : 'putNote',
          input: { noteId: before.id, text: before.text, ...(before.source ? { source: before.source, capturedRevision: before.capturedRevision } : {}) } }) });
      });
      sheet.footer.append(edit, remove);
    };
    paint();
    return { update: paint, destroy() { receipt?.close(); void image; } };
  },
});

// ───────────────────────────────────────── system tools and attachments (parked parts in sheets)
const parked = (id: string) => ({ devices: $('#devices'), forks: $('#forks'), diagnostics: $('#diagnostics-slot') })[id];
const SYSTEM: Record<string, [title: string, subtitle: string]> = {
  devices: ['Devices & access', 'Who can open this notebook, and on which devices.'],
  forks: ['Versions & forks', 'Make your own copy of this page.'],
  diagnostics: ['Diagnostics', 'A snapshot of how this device is doing. Share it when asking for help.'],
};
function ensureDevices() {
  if (devices) return Promise.resolve(devices);
  if (!session || shutDown) return Promise.resolve(undefined);
  const activeSession = session;
  return (devicesLoading ??= import('@tendriller/kit/helpers/devices-view').then(({ mountDevices }) => {
    if (shutDown || !session || session !== activeSession) return undefined;
    devices = mountDevices({
      root: $('#devices'), session: activeSession, pageUrl: pageApiBase(configuration), storage, configuration,
      onAttention: () => { if (!document.querySelector('dialog[open] #devices')) { autoOpenedDevices = true; system.open('devices'); } },
      onAttentionEnd: () => { if (autoOpenedDevices && document.querySelector('dialog[open] #devices')) { autoOpenedDevices = false; system.close(); } },
    });
    return devices;
  }).catch(() => { devicesLoading = null; return undefined; }));
}

function ensureForks() {
  if (pageForks) return Promise.resolve(pageForks);
  if (!session || shutDown) return Promise.resolve(undefined);
  return (pageForksLoading ??= import('@tendriller/kit/helpers/forks-view').then(({ mountPageForks }) => {
    if (shutDown || !session) return undefined;
    pageForks = mountPageForks({ root: $('#forks'), session, configuration: /** @type {Parameters<typeof mountPageForks>[0]['configuration']} */ (configuration) });
    return pageForks;
  }).catch(() => { pageForksLoading = null; return undefined; }));
}

function ensureMedia() {
  if (media) return Promise.resolve(media);
  if (!session || shutDown) return Promise.resolve(undefined);
  return (mediaLoading ??= import('@tendriller/kit/media/panel').then(({ mountReviewedMedia }) => {
    if (shutDown || !session) return undefined;
    media = mountReviewedMedia({
      container: $('#media-panel'), session, runtime: window.tendril, inferenceParticipantKey: configuration.optionalAnalysisPeer,
      getContext: () => live?.snapshot ? { revision: live.snapshot.revision, collection: 'shared-notes' } : { viewCurrent: false },
      blocked: !submission.snapshot.canSubmit, prepareCommit: prepareEvidence, commit: commitEvidence,
      onVoiceDraft: text => { note.setValue([noteInput.value, text].filter(Boolean).join('\n')); retainEditor(); renderComposer(); attach.close(); toast('Added to your note'); },
    });
    return media;
  }).catch(() => { mediaLoading = null; return undefined; }));
}

const system = mountSheet({
  path: '/system', title: id => SYSTEM[id]?.[0] ?? 'Not found',
  onClose(id) { if (id === 'devices') autoOpenedDevices = false; },
  render(id, body, sheet) {
    const node = parked(id);
    if (!node) { body.append(emptyState({ icon: 'search', title: 'Nothing here', body: 'This link points to a part of the app that doesn’t exist.' })); return; }
    sheet.setSubtitle(SYSTEM[id]?.[1] ?? '');
    body.append(node);
    if (id === 'devices') void ensureDevices();
    if (id === 'forks') void ensureForks().then(mounted => mounted?.refresh()).catch(() => {});
    if (id === 'diagnostics') void ensureDiagnostics();
    return () => $('#parking')?.append(node);
  },
});
const attach = mountSheet({
  path: '/attach', title: id => (id === 'voice' ? 'Dictate a note' : 'Add a photo'),
  render(id, body, sheet) {
    const panel = $('#media-panel');
    if (!session || !panel) { body.append(emptyState({ icon: 'clock', title: 'One moment', body: 'Your notebook is still opening. Try again in a second.' })); return; }
    void ensureMedia();
    sheet.setSubtitle(id === 'voice' ? 'Speak, check the words, then add them to your note.' : 'Give it a caption so everyone knows what they’re looking at.');
    $('#media-photo').hidden = id === 'voice'; $('#media-voice').hidden = id !== 'voice';
    body.append(panel);
    return () => $('#parking')?.append(panel);
  },
});
// Drop a photo anywhere on the photo sheet's drop zone.
document.addEventListener('dragover', event => { const zone = (event.target as Element).closest?.('.dropzone'); if (zone) { event.preventDefault(); zone.classList.add('drag'); } });
document.addEventListener('dragleave', event => (event.target as Element).closest?.('.dropzone')?.classList.remove('drag'));
document.addEventListener('drop', event => {
  const zone = (event.target as Element).closest?.('.dropzone'); if (!zone) return;
  event.preventDefault(); zone.classList.remove('drag');
  const file = [...(event.dataTransfer?.files ?? [])].find(f => f.type.startsWith('image/')); if (!file) return;
  const input = $('#media-file'), list = new DataTransfer(); list.items.add(file); input.files = list.files; input.dispatchEvent(new Event('change'));
});
if (!configuration.optionalAnalysisPeer) $('#media-ai').hidden = true;

// ───────────────────────────────────────── submission state, in plain words
const submission = createSubmissionState(state => {
  media?.setBlocked(!state.canSubmit);
  submit.disabled = !state.canSubmit;
  const del = $('#delete'); if (del) del.disabled = !state.canSubmit;
  submissionStatus.textContent = friendlySubmission(state);
  submissionStatus.dataset.tone = state.available ? '' : 'warn';
  renderOutbox();
});
function friendlySubmission(s: ReturnType<typeof createSubmissionState>['snapshot']) {
  if (!s.attached) return 'Opening your notebook… you can start typing.';
  if (s.admissionPhase === 'removed') return 'This browser was removed from the notebook.';
  if (s.admissionPhase === 'waiting-approval') return 'This browser is waiting for approval: see Devices and access.';
  if (s.readOnly) return 'You can read this notebook, but not edit it.';
  if (!s.keyReady) return 'This browser isn’t set up to write here yet. Your draft is kept.';
  if (!s.storageReady) return 'This browser can’t store notes right now. Keep this tab open.';
  if (s.working) return 'Saving…';
  if (s.keysLate) return 'Waiting for this notebook’s key. Notes you save stay on this device and are sent once it arrives.';
  return 'Saves on this device, even offline. ⌘/Ctrl + Enter saves.';
}
function renderDraftHelp() {
  draftHelp.hidden = persistence;
  draftHelp.textContent = 'This browser can’t keep drafts. Copy anything important before you leave.';
}
renderDraftHelp();
// Also runs on pagehide, which can follow the removal page replacing this document: no #note then.
function retainEditor() { if (!$('#note')) return; drafts[editor.id] = noteInput.value; save('drafts', drafts); save('editor', editor); }
function renderComposer() {
  const editing = !editor.isNew;
  heading.textContent = editing ? 'Edit note' : 'New note';
  (submit.lastChild as ChildNode).textContent = editing ? 'Save changes' : 'Save note';
  newNote.hidden = !editing;
  starters.hidden = Boolean(noteInput.value.trim()) || editing;
  composer.classList.toggle('has-text', Boolean(noteInput.value.trim()) || editing);
}
function startNewNote() {
  retainEditor(); editor = { id: crypto.randomUUID(), isNew: true }; save('editor', editor);
  note.setValue(drafts[editor.id] ?? ''); renderComposer(); noteInput.focus();
}
function startEditing(n: { id: string; text: string }) {
  retainEditor(); editor = { id: n.id, isNew: false }; save('editor', editor);
  note.setValue(Object.hasOwn(drafts, n.id) && drafts[n.id] ? drafts[n.id] : n.text); retainEditor(); renderComposer();
  detail.close(); requestAnimationFrame(() => { noteInput.focus(); noteInput.scrollIntoView({ block: 'center', behavior: 'smooth' }); });
}
note.setValue(drafts[editor.id] ?? ''); renderComposer();

// ───────────────────────────────────────── saving, exactly once per intent
// Each save keeps its original intent (operation ID + input) on this device before it is sent. An uncertain
// reply never re-signs: "Try again" retries that same operation, or sends the same intent under the same ID.
const watchers = new Map<string, IntentWatch>();
function rememberIntent(intent: Intent) {
  intents[intent.operationId] = intent;
  const ids = Object.keys(intents);
  if (ids.length > MAX_INTENTS) {
    // Evict oldest already-settled intents first so unresolved Needs-attention entries stay visible.
    const evictable = ids.filter(id => id !== intent.operationId && watchers.get(id)?.inspection?.stored &&
      watchers.get(id)?.inspection?.materialized?.outcome === 'accepted' && !outboxReason(watchers.get(id) as IntentWatch));
    for (const id of evictable.slice(0, Math.max(0, ids.length - MAX_INTENTS))) {
      delete intents[id]; watchers.get(id)?.view.close(); watchers.delete(id);
    }
  }
  save('intents', intents);
}
function forgetIntent(id: string) { clearOnStore.delete(id); save('clear-on-store', [...clearOnStore]); delete intents[id]; save('intents', intents); watchers.get(id)?.view.close(); watchers.delete(id); renderOutbox(); }
function watchIntent(id: string) {
  if (!session || watchers.has(id) || !intents[id]) return watchers.get(id);
  const watch = { inspection: undefined, error: null, failure: null } as IntentWatch;
  watchers.set(id, watch);
  watch.view = createOperationView(session, { operationId: id, observeSessionChanges: true,
    onChange({ inspection, error }) { if (error) return; watch.inspection = inspection; settled(id); renderOutbox(); },
    onError(error: unknown) { watch.error = error; renderOutbox(); } });
  return watch;
}
// A stored intent is a durable save on this device: clear exactly the draft that was sent.
function settled(id: string) {
  const intent = intents[id], inspection = watchers.get(id)?.inspection;
  if (!intent || !inspection?.stored) return;
  (watchers.get(id) as IntentWatch).failure = null;
  if (!clearOnStore.delete(id)) return;
  save('clear-on-store', [...clearOnStore]);
  if (intent.command === 'putNote' && editor.id === intent.input.noteId) {
    const unchanged = noteInput.value.trim() === intent.input.text;
    if (unchanged) note.setValue('');
    if (editor.isNew || unchanged) {
      delete drafts[editor.id];
      editor = { id: crypto.randomUUID(), isNew: true };
    }
    retainEditor();
    renderComposer();
  }
}
function outboxReason(watch: IntentWatch) {
  const inspection = watch.inspection;
  if (watch.failure) return { kind: 'unsent', text: `Not saved yet. ${watch.failure}` };
  if (inspection === null && watch.error) return { kind: 'unsent', text: 'We couldn’t check on this save.' };
  if (inspection === null) return { kind: 'unsent', text: 'Not saved yet. Your words are kept here.' };
  if (!inspection) return null;
  if (inspection.excluded) return { kind: 'late', text: 'This edit arrived too late to count.' };
  if (inspection.materialized?.outcome === 'rejected') return { kind: 'rejected', text: rejectionFeedback(inspection.materialized, { fallback: `Another edit landed first${inspection.materialized.rejectionCode ? ` (${inspection.materialized.rejectionCode})` : ''}.` }) };
  return null;
}
let outboxSignature = '';
function renderOutbox() {
  const rows: HTMLElement[] = [];
  const keys: string[] = [];
  for (const [id, intent] of Object.entries(intents)) {
    const watch = watchers.get(id) ?? (session ? watchIntent(id) : null);
    const reason = watch && outboxReason(watch);
    if (!reason) continue;
    keys.push([id, reason.kind, reason.text, submission.snapshot.available && !submission.snapshot.working].join('|'));
    const words = intent.command === 'deleteNote' ? 'Deleting a note' : intent.command === 'addEvidence' ? `📷 ${intent.input.text}` : intent.input.text.split('\n')[0];
    const acts = el('span.acts');
    if (reason.kind === 'unsent') acts.append(el('button.ds-btn.sm', { type: 'button', dataset: { retry: id }, disabled: !submission.snapshot.available || submission.snapshot.working,
      onclick: () => void submitIntent(intent, true) }, icon('refresh'), 'Try again'));
    else if (intent.command !== 'deleteNote') acts.append(el('button.ds-btn.sm', { type: 'button', dataset: { reuse: id },
      onclick: () => { startEditing({ id: intent.input.noteId, text: intent.input.text }); forgetIntent(id); } }, icon('edit'), 'Use my text again'));
    acts.append(el('button.ds-btn.ghost.sm', { type: 'button', dataset: { dismiss: id }, onclick: () => forgetIntent(id) }, 'Dismiss'));
    rows.push(el('li', { dataset: { operationId: id, state: reason.kind } }, el('span.what', words || 'A note'), el('span.why', reason.text), acts));
  }
  // Rebuild only when something changed, so a button is never swapped out mid-click.
  const signature = keys.join('\n');
  if (signature === outboxSignature) return;
  outboxSignature = signature;
  outboxList.replaceChildren(...rows);
  outbox.hidden = !rows.length;
}
async function submitIntent(intent: Intent, retry = false) {
  let done: ReturnType<typeof submission.begin>;
  try { done = submission.begin('submit'); }
  catch (error) { toast(friendlySubmission(submission.snapshot), { tone: 'danger' }); return; }
  rememberIntent(intent);
  const watch = watchIntent(intent.operationId);
  try {
    if (!session) throw Error('Your notebook is still opening.');
    const retained = retry ? await session.operations.get(intent.operationId) : null;
    const operation = (retained ? await session.operations.retry(intent.operationId) : await session.command(intent.command, intent.input, { operationId: intent.operationId })) as RemoteLogOperation;
    diagnostics.update({ lastStoredOperationId: intent.operationId });
    if (watch) { watch.failure = null; watch.inspection = await operation.inspect(); }
    settled(intent.operationId);
    if (retry) toast('Saved');
    return true;
  } catch (error) {
    if (watch) watch.failure = friendlyError(error);
    await watch?.view.refresh().catch(() => {});
    return Boolean(watch?.inspection?.stored);
  } finally { done(); renderOutbox(); }
}
const errorMessage = (error: unknown) => (error as { message?: string } | null | undefined)?.message;
const friendlyError = (error: unknown) => /reply|network|fetch|timeout|unreachable/i.test(errorMessage(error) ?? '') ? 'The connection dropped mid-save.' : (errorMessage(error) ?? 'Something went wrong.');
form.addEventListener('submit', event => {
  event.preventDefault();
  const text = noteInput.value.trim();
  if (!text) { note.setError('Write something first.'); noteInput.focus(); return; }
  retainEditor();
  const operationId = crypto.randomUUID();
  clearOnStore.add(operationId); save('clear-on-store', [...clearOnStore]);
  form.dataset.lastOperation = operationId; // the save just sent, for agents and test harnesses
  void submitIntent({ operationId, command: 'putNote', input: { noteId: editor.id, text } });
});

// ───────────────────────────────────────── the list
function renderNotes(snapshot: NotesSnapshot) {
  const value = snapshot.value as Note[];
  more = value.length > shown; notes = more ? value.slice(-shown) : value;
  hasSnapshot = true; stale = snapshot.stale === true; lastSnapshot = snapshot; if (!stale) viewError.hidden = true;
  collection.setItems(notes);
  renderCount(); renderEmpty(); detail.refresh();
}
function renderCount() {
  if (!lastSnapshot) return;
  const sync = syncState(syncStatus, { stale });
  older.hidden = !more;
  const counted = `${notes.length} ${notes.length === 1 ? 'note' : 'notes'}${more ? ' (newest)' : ''}`;
  shell.setSubtitle(sync.text ? `${counted} · ${sync.text}` : counted);
  // Machine-readable for test and chaos harnesses; people read the subtitle.
  Object.assign($('#count').dataset, { sync: sync.kind, snapshot: lastSnapshot.revision?.digest?.slice(0, 12) ?? '', current: String(!stale) });
}
// Admitted, but this device lacks the notebook's key: its notes cannot all be read here. Late, a person hears of it
const waitingForKeys = () => admissionState?.waitingForKeys === true;
const keysLate = () => admissionState?.keysLate === true;
function renderEmpty() {
  if (keysLate()) {
    notesBox.hidden = true; emptyBox.hidden = false; emptyBox.dataset.state = 'waiting-keys';
    emptyBox.replaceChildren(emptyState({ icon: '🔑', title: admissionState?.homeUnlock ? 'Open this notebook with your Home' : 'Waiting for this notebook’s key',
      body: admissionState?.homeUnlock ? 'Your Home holds its key and opens it on this device, even when no other device is on.'
        : 'Another device or your agent shares the key once it is online. Your notes appear then.',
      action: { label: admissionState?.homeUnlock ? 'Open with Home' : 'Devices & access', icon: 'key', run: () => system.open('devices') } }));
    return;
  }
  const effectiveHistory = reads?.historyFor(lastSnapshot) ?? history;
  const zero = zeroRecordState(effectiveHistory, { empty: 'Your notebook is empty' });
  const none = hasSnapshot && notes.length === 0;
  notesBox.hidden = none; emptyBox.hidden = !none; emptyBox.dataset.state = zero.kind;
  if (!none) return;
  // Not empty: its key is on the way
  if (waitingForKeys()) { emptyBox.dataset.state = 'opening'; emptyBox.replaceChildren(emptyState({ icon: 'cloud', title: 'Fetching notes…', body: 'They appear in a moment.' })); return; }
  emptyBox.replaceChildren(zero.kind === 'empty'
    ? emptyState({ icon: '📝', title: 'Your notebook is empty', body: 'Write the first note. Everyone you share this page with sees it.',
      action: { label: 'Write a note', icon: 'edit', run: () => noteInput.focus() },
      suggestions: STARTERS.map(([emoji, label, text]) => ({ label: `${emoji} ${label}`, run: () => { note.setValue(text()); retainEditor(); renderComposer(); noteInput.focus(); } })) })
    : emptyState({ icon: zero.kind === 'unknown' ? 'offline' : 'cloud', title: zero.kind === 'joining' ? 'Waiting to join' : zero.kind === 'unknown' ? 'Offline for now' : 'Fetching notes…', body: zero.text }));
}
function showViewError(error: unknown) {
  stale = true; viewError.hidden = false;
  viewError.replaceChildren(icon('alert'), el('p', 'Couldn’t refresh your notes. You’re seeing the last copy on this device, and you can keep writing.', el('small', errorMessage(error) ?? '')));
  if (!hasSnapshot) shell.setSubtitle('Notes unavailable right now');
  renderCount(); detail.refresh();
}
let savingOffline = false;
async function saveOffline() {
  if (savingOffline) return;
  savingOffline = true;
  // A few megabytes: said for as long as it takes, and gone before the answer is
  const progress = toast('Saving for offline use. Keep this page open…', { icon: 'download', duration: 130_000 });
  let message = 'Ready offline: this notebook now opens without a connection.', tone: string | undefined;
  try { await window.tendril.publication.saveOffline(); }
  catch (error) { message = `Couldn’t save for offline use. ${errorMessage(error)}`; tone = 'danger'; }
  savingOffline = false;
  progress.element.remove();
  toast(message, { tone });
}

// ───────────────────────────────────────── connection, in plain words
function renderConnection() {
  let text = 'Ready.', tone = null, needsAccess = false;
  if (openError) { text = `Couldn’t open your notebook: ${openError}. Your draft is safe.`; tone = 'danger'; }
  else if (retryNotice) { text = retryNotice; tone = 'warn'; }
  else if (submission.snapshot.admissionPhase === 'checking') { text = 'Checking this device’s access…'; tone = 'info'; }
  else if (submission.snapshot.readOnly) { text = 'You can read this notebook, but not edit it.'; tone = 'info'; }
  else if (lastStatus && (!lastStatus.canAuthor || keysLate() || (submission.snapshot.admissionPhase && !['admitted', 'visiting'].includes(submission.snapshot.admissionPhase)))) {
    needsAccess = true; tone = 'warn';
    const access = describeAdmissionStatus(lastStatus, admissionState);
    text = access.phase === 'key-required' ? access.detail ?? '' : 'This browser cannot write to the notebook yet. Check Devices and access.';
  }
  // A notice, never a block: a members checkpoint this device dropped for not matching the history
  else if (lastStatus && describeAdmissionStatus(lastStatus, admissionState).notice) { text = describeAdmissionStatus(lastStatus, admissionState).notice ?? ''; tone = 'info'; }
  connectionStatus.textContent = text;
  // Machine-readable for test and chaos harnesses: who may write, peers, database phase.
  Object.assign(connectionStatus.dataset, {
    ready: openError || !lastStatus || waitingForKeys() || (submission.snapshot.admissionPhase && !['admitted', 'visiting'].includes(submission.snapshot.admissionPhase)) ? '' : submission.snapshot.readOnly ? 'read' : lastStatus.canAuthor ? 'author' : '',
    peers: String(lastStatus?.connectedPeers ?? 0), database: String(lastStatus?.database ?? '') });
  connectionBanner.hidden = !tone; connectionBanner.dataset.tone = tone ?? '';
  accessButton.hidden = !needsAccess; reconnect.hidden = !openError;
}
async function connect() {
  openError = null; renderConnection();
  try {
    attachment = await openBrowserOwner({
      workerUrl: new URL('./worker.mjs', import.meta.url), profileId, applicationId: configuration.applicationId, configuration: configuration as BrowserPageConfiguration,
      context: { viewId }, timeoutMs: 30_000,
      // Transient failures (host unreachable, 429, 5xx, timeouts) retry by themselves.
      onRetry: ({ delayMs }) => { retryNotice = `Can’t reach the server. Trying again in ${Math.ceil(delayMs / 1000)} s; your draft stays on this device.`; renderConnection(); },
    });
    retryNotice = '';
    session = attachment.session; me = bindSessionIdentity(session);
    reads = currentSnapshotReads(session);
    // People and devices by name where the notebook knows one; "You" for this device.
    setIdentityResolver(key => {
      if (me?.isMe(key)) return { name: 'You' };
      const low = typeof key === 'string' ? key.toLowerCase() : '';
      const member = admissionState?.members?.find(item => item.principalId?.toLowerCase() === low || item.publicKey?.toLowerCase() === low);
      const label = member?.label && !/^browser device$/i.test(member.label) ? member.label : null;
      if (member) return { name: label ?? undefined, kind: member.subject === 'agent' ? 'agent' : 'person' };
      // A guest's note carries the name it wrote under, if it kept one
      const guest = notes.find(item => item.author === key && item.authorName);
      return guest ? { name: guest.authorName, kind: 'person' } : null;
    });
    if (typeof session.extensions?.call === 'function') {
      const extensions = session.extensions;
      const call = (name: string, ...args: unknown[]) => extensions.call(name, args);
      void call('name.state').then(answer => {
        const state = answer as { mode?: string; guestWrites?: boolean; signedIn?: boolean } | null;
        if (state?.mode !== 'guest' && !(state?.mode === 'visitor' && state.guestWrites)) return;
        guestName.hidden = false;
        mountNameLine(guestName, { call, keep: state.signedIn });
      }).catch(() => {});
    }
    syncStatus = session.status ?? null;
    submission.update({ attached: true, admissionPhase: typeof session.extensions?.call === 'function' ? 'checking' : null });
    lastStatus = session.status;
    shell.bindSession(session, { stale: () => stale });
    session.onStatus(status => {
      lastStatus = status; submission.application(status);
      const syncChanged = syncState(status).kind !== syncState(syncStatus).kind; syncStatus = status;
      const nextHistory = status.extensions?.history ?? null;
      if (nextHistory !== history) {
        history = nextHistory;
        reads?.updateHistory(history);
        if (history === 'current' && live) void reads?.refresh(live).then(renderEmpty).catch(() => {});
        renderEmpty();
      }
      if (syncChanged && !stale) renderCount();
      const sessionStatus = { phase: status.phase, canAuthor: status.canAuthor, connectedPeers: status.connectedPeers, history: status.extensions?.history ?? null };
      diagnostics.update({ localOwnerStatus: 'open', sessionStatus });
      renderConnection();
    });
    stopAdmission?.();
    // The cast: the page session is what observeAdmission reads, typed more widely
    stopAdmission = observeAdmission(session as unknown as Parameters<typeof observeAdmission>[0], next => {
      const shown = `${waitingForKeys()}${keysLate()}`;
      admissionState = next;
      submission.admission(next);
      renderConnection();
      if (shown !== `${waitingForKeys()}${keysLate()}`) renderEmpty();
      const needsDevices = next && (
        next.phase !== 'admitted'
        || next.waitingForKeys === true
        || next.keysLate === true
        || (next.pending?.length ?? 0) > 0
        || (next.notices?.length ?? 0) > 0
        || (next.departures?.length ?? 0) > 0
        || Boolean(next.agentAsks?.waiting)
        || next.recoveryCode === 'used'
        || /^#(?:admit|invite)=/u.test(location.hash)
      );
      if (needsDevices) void ensureDevices();
    }, () => { submission.admission(null); renderConnection(); });

    // The casts: the page session's types are wider than the runtime's (a description's id may be null, delivery 'none')
    window.tendril.application.install(createApplicationBackend(session as unknown as Parameters<typeof createApplicationBackend>[0]) as unknown as Parameters<typeof window.tendril.application.install>[0]);
    window.tendril.signals.install(session.signals as unknown as Parameters<typeof window.tendril.signals.install>[0]);
    window.tendril.transport.install(session);
    // `devices-view` (198 KB / 62 KB br), `diagnostics-panel`, and `lazy-media` stay off the
    // cold-open critical path: loaded on demand or after the first render.
    agent = createAgentSuggestions(session);
    agent.subscribe(() => { for (const fn of agentListeners) fn(); });
    for (const fn of agentListeners) fn();
    // Every current snapshot is persisted for the next launch's first paint.
    const readNotes = createNotesReader();
    // The cast: these reads hand out the session's read views and announce a change with no arguments
    const source = reads as unknown as ReactiveSession<LogReadView, ReactiveStatus>;
    const liveView = createLiveView(source, captured => readNotes(captured, shown + 1), { onError: showViewError });
    live = liveView;
    liveView.subscribe(snapshot => { void savePersistedSnapshot(viewKey, profileId, snapshot); renderNotes(snapshot); });
    for (const id of Object.keys(intents)) watchIntent(id);
    renderOutbox(); detail.refresh();
    try { await liveView.ready({ timeoutMs: 30_000 }); } catch (error) { showViewError(error); }
    window.tendril.ready();
    // Load secondary non-critical panels (dev telemetry, diagnostics, signal requests, reviewed media, devices) after first paint & ready.
    const activeSession = session;
    void Promise.all([
      Promise.all([
        import('@tendriller/kit/helpers/dev-telemetry'),
        import('@tendriller/kit/helpers/diagnostics-panel'),
      ]).then(([{ mountDevTelemetry }, { registerLifecycleFlush: onFlush }]) => {
        if (shutDown) return;
        const mounted = mountDevTelemetry({ session: activeSession, runtime: window.tendril });
        telemetry = mounted;
        unregisterFlush = onFlush(() => mounted.sendSnapshot());
        // The machine-readable report (#tendriller-diagnostics) is there whether or not its sheet was opened
        void ensureDiagnostics();
      }).catch(() => {}),
      import('@tendriller/kit/helpers/signal-request').then(({ createSignalRequests }) => {
        if (shutDown) return;
        appRequests = createSignalRequests(activeSession, { peer: configuration.optionalAnalysisPeer });
        Object.assign(window, { appRequests }); // for the page's console and the network checks
      }).catch(() => {}),
      // Page options, Agents & MCP: the owner connects an assistant to this page
      import('@tendriller/kit/helpers/hosted-mcp').then(({ enableHostedMcp }) => {
        if (!shutDown) hostedMcp = enableHostedMcp({ session: activeSession });
      }).catch(error => console.error('Connecting an assistant is not available', error)),
      ensureMedia(),
      ensureDevices(),
    ]);
  } catch (error) { openError = errorMessage(error) ?? null; renderConnection(); }
}
// Stale-while-revalidate first paint: this device's last snapshot (IndexedDB), before the Worker opens.
void persistedSnapshot(viewKey, profileId).then(saved => { if (saved && !live?.snapshot) renderNotes(saved); });
let shutDown = false;
function shutdown() {
  if (shutDown) return; shutDown = true;
  for (const watch of watchers.values()) watch.view.close();
  telemetry?.close(); unregisterFlush?.(); media?.close(); mediaUrls?.destroy(); agent?.destroy(); appRequests?.close(); hostedMcp?.close(); live?.close(); stopAdmission?.();
  devices?.close(); pageForks?.close(); void attachment?.detach().catch(() => {});
}
window.addEventListener('pagehide', event => { retainEditor(); if (event.persisted) void attachment?.suspend().catch(() => {}); else shutdown(); });
// A removal wipe (or "Sign out and remove") replaces this document: stop every view and listener first.
window.tendril?.local?.onClose?.(shutdown);
// Resume re-sends status and one change notice, so the live view re-derives by itself.
window.addEventListener('pageshow', event => { if (event.persisted) void attachment?.resume().catch(() => {}); });
submission.update({});
void connect();

// Media is staged only after an explicit reviewed Save (or separately consented analysis).
// Its exact semantic intent is retained before dispatch, like edits.
type ReviewedPhoto = Parameters<NonNullable<Parameters<typeof import('@tendriller/kit/media/panel').mountReviewedMedia>[0]['prepareCommit']>>[0];
/** What the person reviewed carries their caption. */
const reviewedText = (reviewed: unknown) => (reviewed as { text?: string }).text;
async function prepareEvidence({ candidate, reviewed, operationId, signal }: ReviewedPhoto) {
  if (!session) throw Error('Your notebook is still opening.');
  signal.throwIfAborted(); const text = reviewedText(reviewed)?.trim(); if (!text || text.length > 2000) throw Error('Write a caption of up to 2,000 characters.');
  const source = await preparePhotoSource(session, { candidate, source: (reviewed as { source?: PhotoSource }).source, signal });
  const capturedRevision = JSON.stringify((candidate.context as { revision?: unknown } | null | undefined)?.revision ?? { viewCurrent: false }); if (capturedRevision.length > 16384) throw Error('Captured revision exceeds the reviewed input bound');
  rememberIntent({ operationId, command: 'addEvidence', input: { noteId: operationId, text, source, capturedRevision } });
}
async function commitEvidence({ candidate, reviewed, operationId, signal }: ReviewedPhoto) {
  if (!session) throw Error('Your notebook is still opening.');
  signal.throwIfAborted(); const intent = intents[operationId];
  if (intent?.command !== 'addEvidence' || intent.input.source?.candidateId !== candidate.id || intent.input.source.sha256 !== candidate.sha256 || intent.input.text !== reviewedText(reviewed)?.trim()) throw Error('This photo note changed after it was prepared. Check it in Needs attention.');
  const done = submission.begin('submit');
  const watch = watchIntent(operationId);
  try {
    const previous = await session.operations.get(operationId), operation = (previous ? await session.operations.retry(operationId) : await session.command(intent.command, intent.input, { operationId })) as RemoteLogOperation;
    const inspection = await operation.inspect(); if (watch) watch.inspection = inspection;
    settled(operationId);
    diagnostics.update({ lastStoredOperationId: operationId }); toast('Photo note saved');
    return { stored: true, operationId, materialized: inspection.materialized };
  } catch (error) { if (watch) watch.failure = friendlyError(error); throw error; }
  finally { done(); renderOutbox(); }
}
