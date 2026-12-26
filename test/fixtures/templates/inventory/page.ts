import { mountPageForks } from '@tendriller/kit/helpers/forks-view';
import { mountDiagnosticsPanel, registerLifecycleFlush } from '@tendriller/kit/helpers/diagnostics-panel';
import { mountDevTelemetry } from '@tendriller/kit/helpers/dev-telemetry';
import { createOperationView } from '@tendriller/kit/helpers/operation-view';
import { openBrowserOwner, type BrowserPageSession } from '@tendriller/core/browser-owner';
import { createLiveView, createViewStore, createApplicationBackend, isSigningPublicKeyHex, applicationCommand } from '@chronolog/peer-session/browser';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { createSubmissionState, type SubmissionAdmissionState } from '@tendriller/kit/helpers/submission-state';
import { mountDevices } from '@tendriller/kit/helpers/devices-view';
import { listPendingProposals } from '@tendriller/kit/helpers/proposals';
import { listUnresolvedConflicts, resolveConflictEntry } from '@tendriller/kit/ui/finality';
import { renderProposalCard } from '@tendriller/kit/ui/proposal-card';
import { mountPageRecovery } from '@tendriller/kit/ui/trusted-contacts';
import { definition, deriveInventory } from './domain.ts';
import { currentSnapshotReads, liveViewKey, persistedSnapshot, savePersistedSnapshot, syncState, zeroRecordState } from '@tendriller/kit/helpers/persisted-view';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { pageElement, untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import {
  adoptDesign, mountAppShell, mountSheet, mountCollection, mountSmartInput, localSuggestions,
  emptyState, setIdentityResolver, toast, confirmInPlace, whatsThis, chip, el, icon, renderValue,
} from '@tendriller/kit/ui/design';

// A shared stock list: bins with counts, moves between them, and a short history of moves. Every bin opens on its
// own page (#/bins/<id>); a move opens at #/move/<from>. Counts are guarded: a change says what it expected, so
// two people editing at once can't silently overwrite each other. Advanced tools live under ⋯ → Developer tools.

interface Bin {
  id: string;
  units: number;
  label?: string;
}

interface TransferRow {
  id: string;
  from: string;
  to: string;
  units: number;
}

interface InventoryValue {
  stock: Bin[];
  transfers: TransferRow[];
  columns: string[];
  catalog: Array<{ name: string; type: string }>;
  hasLabel: boolean;
}

interface InventorySnapshot {
  revision?: { digest?: string };
  value: InventoryValue;
  stale?: boolean;
}

interface PendingIntent {
  operationId: string;
  command: string;
  input: Record<string, unknown>;
  authorTimestampMs?: string;
}

interface AttentionEntry {
  kind: string;
  text: string;
}

interface AdmissionMember {
  publicKey?: string;
  label?: string;
  subject?: string;
  self?: boolean;
  reader?: boolean;
  writer?: boolean;
}

interface AdmissionState extends SubmissionAdmissionState {
  members?: AdmissionMember[];
}

type OperationInspection = Awaited<ReturnType<NonNullable<Awaited<ReturnType<BrowserPageSession['operations']['get']>>>['inspect']>>;

type SubmissionViewState = {
  canSubmit?: boolean;
  canInspect?: boolean;
  canRetry?: boolean;
  readOnly?: boolean;
  message?: string;
};

type SessionStatus = BrowserPageSession['status'] & {
  canAuthor?: boolean;
  awaitingKeys?: boolean;
  connectedPeers?: number;
  database?: string;
  extensions?: { history?: string | null };
};

const $ = (id: string) => pageElement(id);
adoptDesign(document);
const diagnostics = mountDiagnosticsPanel($('#diagnostics-slot') ?? document.body, { appName: 'Shared inventory' });
let telemetry: ReturnType<typeof mountDevTelemetry> | undefined;
let unregisterFlush: (() => void) | undefined;
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
// Removed from this device while the configuration loaded: start nothing more.
await untilLocalOpen();
const profileId = browserProfileId(configuration.applicationId);
// Drafts and retained intents; every write is a no-op once a removal wipe starts.
const { storage, viewId } = openPageStorage({ profileId });
const local = createViewStore({ storage, applicationId: configuration.applicationId, profileId, viewId });
const viewKey = liveViewKey('inventory');
const read = <T,>(key: string, fallback: T): T => { try { return (local.readDraft(key) as T | null | undefined) ?? fallback; } catch { return fallback; } };
const save = (key: string, value: unknown): void => { try { local.writeDraft(value, key); } catch { toast('Couldn’t keep your draft on this device. Finish this change before leaving.', { tone: 'danger' }); } };
const intents = read<Record<string, PendingIntent>>('intents', {});
const attention = read<Record<string, AttentionEntry>>('attention', {});
let session: BrowserPageSession | undefined;
let attachment: Awaited<ReturnType<typeof openBrowserOwner>> | undefined;
let live: { refresh(): unknown; snapshot: unknown; ready(opts?: { timeoutMs?: number }): Promise<unknown>; subscribe(cb: (snap: unknown) => void): unknown; close(): void } | undefined;
let reads: ReturnType<typeof currentSnapshotReads> | undefined;
let devices: ReturnType<typeof mountDevices> | undefined;
let pageForks: ReturnType<typeof mountPageForks> | undefined;
let stopAdmission: (() => void) | undefined;
let snapshot: InventorySnapshot | null = null;
let stale = false;
let operationView: ReturnType<typeof createOperationView> | undefined;
let observedOperationId: string | undefined;
let syncStatus: SessionStatus | null = null;
let lastStatus: SessionStatus | null = null;
let admissionState: AdmissionState | null = null;
let me: string | null = null;
let openError: string | null = null;
let retryNotice = '';
const MAX_INTENTS = 50;

// ───────────────────────────────────────── words
const describe = (intent: PendingIntent | undefined): string => {
  const i = intent?.input ?? {};
  switch (intent?.command) {
    case 'addBin': return `Add “${String(i.id)}” with ${String(i.units)} ${plural(i.units)}`;
    case 'setUnits': return `Set “${String(i.id)}” to ${String(i.units)} ${plural(i.units)}`;
    case 'deleteBin': return `Delete “${String(i.id)}”`;
    case 'setLabel': return `Label “${String(i.id)}”`;
    case 'transfer': return `Move ${String(i.units)} ${plural(i.units)} from “${String(i.from)}” to “${String(i.to)}”`;
    case 'initialize': return 'Set up the starter bins';
    case 'addLabels': return 'Add a label column';
    case 'grantBinWrites': return 'Allow another device to change counts';
    default: return 'A change';
  }
};
const plural = (n: unknown): string => (Number(n) === 1 ? 'unit' : 'units');
const rejection = (code?: string): string => ({
  balance_changed: 'The counts changed before this landed (balance_changed). Check the numbers and try again.',
  missing_bin: 'That bin doesn’t exist any more (missing_bin).', bin_exists: 'A bin with that name already exists (bin_exists).',
  STALE: 'Someone else’s change landed first (STALE).',
} as Record<string, string>)[code ?? ''] ?? `It didn’t go through${code ? ` (${code})` : ''}. Nothing was lost.`;
const binName = (bin: Bin): string => (bin.label ? bin.label : bin.id);
const stock = (): Bin[] => snapshot?.value.stock ?? [];
const findBin = (id: string): Bin | null => stock().find(row => row.id === id) ?? null;

// ───────────────────────────────────────── shell
$('#boot')?.remove();
const addButton = el('button.ds-btn.sm', { type: 'button', id: 'add-bin', title: 'Add a bin', onclick: () => { binName$.focus(); binName$.scrollIntoView({ block: 'center', behavior: 'smooth' }); } }, icon('plus'), el('span', 'Add a bin'));
const moveButton = el('button.ds-btn.secondary.sm', { type: 'button', id: 'move', title: 'Move units between bins', onclick: () => move.open('new') }, icon('send'), el('span', 'Move'));
const shell = mountAppShell(document.body, {
  icon: '📦', title: document.title || 'Shared inventory', subtitle: 'Opening…', actions: [moveButton, addButton],
  menu: [
    { section: 'This inventory' },
    { label: 'Devices & access', hint: 'Invite people, add your phone', icon: 'devices', run: () => system.open('devices') },
    { label: 'Versions & forks', hint: 'Try changes on a copy', icon: 'branch', run: () => system.open('forks') },
    { label: 'Use it offline', hint: 'Keep the whole app on this device', icon: 'download', run: () => void saveOffline() },
    '-', { section: 'Behind the scenes' },
    { label: 'Proposals & conflicts', hint: 'Changes waiting for review', icon: 'inbox', run: () => system.open('proposals') },
    { label: 'Backup contacts', hint: 'People who can help you recover', icon: 'shield', run: () => system.open('recovery') },
    { label: 'Developer tools', hint: 'Look up a change, schema, grants', icon: 'code', run: () => system.open('developer') },
    { label: 'Diagnostics', hint: 'For when something feels off', icon: 'pulse', run: () => system.open('diagnostics') },
  ],
});
const summaryHeading = shell.header.querySelector('.ds-apptitle p');
if (summaryHeading) summaryHeading.id = 'summary';
const layout = el('div.inv-layout'), main = el('div.inv-main'), side = el('div.inv-side');
layout.append(main, side); shell.main.append(layout);

const connectionStatus = el('p', { id: 'session-status', role: 'status' }, 'Opening your inventory…');
const reconnect = el('button.ds-btn.sm', { type: 'button', hidden: true, onclick: () => location.reload() }, icon('refresh'), 'Try again');
const accessButton = el('button.ds-btn.secondary.sm', { type: 'button', hidden: true, onclick: () => system.open('devices') }, icon('devices'), 'Devices & access');
const connectionBanner = el('div.banner', { hidden: true, dataset: { tone: 'warn' } }, icon('alert'), connectionStatus, accessButton, reconnect);
const viewError = el('div.banner', { id: 'view-error', hidden: true, dataset: { tone: 'warn' }, role: 'alert' });

// Quick add: a name with suggestions, a count with a stepper. The label field appears once the table has labels.
const quick = el('form.quick.ds-card', { id: 'bin-form', novalidate: true });
const binNameBox = el('div.ds-field');
const nameInput = mountSmartInput(binNameBox, { id: 'bin-id', label: 'New bin', required: true, placeholder: 'Shelf A, Van, Freezer…', maxlength: 128, field: 'bin',
  providers: [localSuggestions(() => ['Shelf A', 'Shelf B', 'Back room', 'Van', 'Freezer', 'Front desk'].filter(name => !findBin(slugOf(name))).map(value => ({ value })))],
  onSubmit: () => quick.requestSubmit() });
const binName$ = nameInput.input;
const unitsInput = el('input.ds-input', { id: 'bin-units', type: 'number', inputmode: 'numeric', min: 0, max: 1000000, defaultValue: '0', 'aria-label': 'Starting count' });
const stepper = (input: HTMLInputElement, label: string) => el('div.stepper',
  el('button.ds-btn.secondary.round.sm', { type: 'button', 'aria-label': `Fewer ${label}`, onclick: () => bump(input, -1) }, '−'), input,
  el('button.ds-btn.secondary.round.sm', { type: 'button', 'aria-label': `More ${label}`, onclick: () => bump(input, 1) }, icon('plus')));
const bump = (input: HTMLInputElement, d: number): void => { input.value = String(Math.max(Number(input.min || 0), (Number(input.value) || 0) + d)); input.dispatchEvent(new Event('input', { bubbles: true })); };
const labelInput = el('input.ds-input', { id: 'bin-label', maxlength: 200, placeholder: 'Optional label, e.g. “Winter tyres”' });
const labelBox = el('div.ds-field.label-field', { id: 'label-editor', hidden: true }, el('label', { for: 'bin-label' }, 'Label'), labelInput);
const addSubmit = el('button.ds-btn.add', { type: 'submit', name: 'action', value: 'add', 'data-write': '', disabled: true }, icon('plus'), 'Add bin');
quick.append(binNameBox, el('div.ds-field', el('label', { for: 'bin-units' }, 'Count'), stepper(unitsInput, 'units')), addSubmit, labelBox);
const slugOf = (name: string): string => name.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9_-]/g, '').slice(0, 128);
const quickDraft = read<{ id?: string; units?: string; label?: string }>('quick', {});
binName$.value = quickDraft.id ?? ''; unitsInput.value = quickDraft.units ?? '0'; labelInput.value = quickDraft.label ?? '';
for (const input of [binName$, unitsInput, labelInput]) input.addEventListener('input', () => save('quick', { id: binName$.value, units: unitsInput.value, label: labelInput.value }));
quick.addEventListener('submit', event => {
  event.preventDefault();
  const id = binName$.value.trim(), units = Number(unitsInput.value);
  if (!id) { nameInput.setError?.('Name the bin first, e.g. “Shelf A”.'); binName$.focus(); return; }
  if (findBin(id)) { nameInput.setError?.(`“${id}” already exists. Open it to change its count.`); return; }
  if (!Number.isSafeInteger(units) || units < 0 || units > 1_000_000) { toast('Use a whole number between 0 and 1,000,000.', { tone: 'danger' }); unitsInput.focus(); return; }
  nameInput.setError?.(null);
  const label = labelInput.value.trim();
  void command('addBin', { id, units }).then(ok => {
    if (!ok) return;
    if (label && snapshot?.value.hasLabel) void command('setLabel', { id, label });
    // Reset emits the event that lets the runtime recheck its typed-draft guard.
    quick.reset(); save('quick', {});
    toast(`Added ${id}`, { action: { label: 'Open', run: () => bin.open(id) } });
  });
});

// Needs attention: changes that didn't save, or that a later change overruled.
const outboxList = el('ul');
const outbox = el('section.outbox.ds-card', { id: 'outbox', hidden: true, 'aria-labelledby': 'outbox-title' }, el('h2', { id: 'outbox-title' }, icon('alert'), 'Needs attention'), outboxList);

const collection = mountCollection(main, {
  items: null as Bin[] | null, label: 'Bins', noun: ['bin', 'bins'],
  search: { placeholder: 'Find a bin' },
  href: row => bin.href(row.id),
  toCard: row => ({ icon: row.units === 0 ? '🪫' : '📦', title: binName(row), subtitle: `${row.units.toLocaleString()} ${plural(row.units)}${row.label ? ` · ${row.id}` : ''}`,
    badge: row.units === 0 ? { text: 'Empty', tone: 'warn' } : row.units <= 2 ? { text: 'Running low', tone: 'info' } : null }),
  filters: [{ id: 'all', label: 'All' }, { id: 'stocked', label: 'In stock', test: row => row.units > 0 }, { id: 'empty', label: 'Empty', test: row => row.units === 0 }],
  sorts: [
    { id: 'name', label: 'By name', compare: (a, b) => binName(a).localeCompare(binName(b)) },
    { id: 'most', label: 'Most units', compare: (a, b) => b.units - a.units || a.id.localeCompare(b.id) },
    { id: 'fewest', label: 'Fewest units', compare: (a, b) => a.units - b.units || a.id.localeCompare(b.id) },
  ],
  empty: { icon: '📦', title: 'No bins yet', body: 'Add a bin above, or start with two example bins to try moving stock between them.',
    action: { label: 'Create starter bins', icon: 'sparkle', run: () => void command('initialize', null) } },
});
collection.element.id = 'stock';
main.prepend(connectionBanner, viewError, outbox, quick);

const movesList = el('ul.moves', { id: 'receipts', 'aria-label': 'Recent moves' });
const movesEmpty = el('p.ds-hint', { style: 'margin:0' }, 'Moves between bins show up here.');
side.append(el('section.ds-card.card-pad', el('h2', icon('send'), 'Recent moves'), movesList, movesEmpty));

// ───────────────────────────────────────── a bin, opened
const bin = mountSheet({
  path: '/bins',
  title: id => { const found = findBin(id); return found ? binName(found) : 'Bin'; },
  render(id, body, sheet) {
    let editing: string | null = null;
    const paint = (): void => {
      const row = findBin(id);
      body.replaceChildren(); sheet.footer.replaceChildren();
      const detail = el('div', { id: 'bin-detail' });
      body.append(detail);
      if (!row) {
        sheet.setTitle('Not here right now');
        detail.append(emptyState({ icon: 'search', title: `“${id}” isn’t in the inventory right now`, body: snapshot ? 'It may have been deleted on another device. The link still works if it comes back.' : 'Your inventory is still opening…' }));
        return;
      }
      sheet.setTitle(binName(row)); sheet.setSubtitle(row.label ? row.id : '');
      // The count you see is the one your change will expect: if someone else changes it first, yours is refused rather than overwriting theirs.
      const count = el('input.ds-input', { id: 'bin-new-units', type: 'number', min: 0, max: 1000000, inputmode: 'numeric', value: String(editing ?? row.units), 'aria-label': 'New count' });
      count.addEventListener('input', () => { editing = count.value; saveCount.disabled = Number(count.value) === row.units || !sub().canSubmit; });
      const saveCount = el('button.ds-btn', { type: 'button', id: 'bin-save', disabled: true }, icon('check'), 'Save count');
      saveCount.addEventListener('click', async () => {
        const units = Number(count.value);
        if (!Number.isSafeInteger(units) || units < 0) { toast('Use a whole number, 0 or more.', { tone: 'danger' }); return; }
        if (await command('setUnits', { id: row.id, expectedUnits: row.units, units })) { editing = null; toast(`${binName(row)}: ${units} ${plural(units)}`, { undo: () => void command('setUnits', { id: row.id, expectedUnits: units, units: row.units }) }); }
      });
      body.append(el('div.sheet-section', el('p.big-count', el('strong', row.units.toLocaleString()), el('span', plural(row.units))),
        el('div.row', stepper(count, 'units'), saveCount),
        el('p.ds-hint', { style: 'margin:0' }, 'If someone else changes this count first, yours is refused instead of overwriting theirs. ', whatsThis('Every count change says which number it expected. If the number moved in the meantime, the change is refused and shows under Needs attention, so nobody’s update is silently lost.', { title: 'Guarded counts' }))));
      if (snapshot?.value.hasLabel) {
        const label = el('input.ds-input', { id: 'bin-label-edit', maxlength: 200, value: row.label ?? '', placeholder: 'What’s in it?' });
        const store = el('button.ds-btn.secondary.sm', { type: 'button' }, 'Save label');
        store.addEventListener('click', async () => { if (await command('setLabel', { id: row.id, label: label.value.trim() })) toast('Label saved'); });
        body.append(el('div.sheet-section', el('h3', 'Label'), el('div.row', label, store)));
      }
      const related = (snapshot?.value.transfers ?? []).filter(t => t.from === row.id || t.to === row.id).slice(-5).reverse();
      body.append(el('div.sheet-section', el('h3', 'Moves'), related.length ? el('ul.moves', related.map(moveItem)) : el('p.ds-hint', { style: 'margin:0' }, 'No moves in or out yet.')));
      const dev = el('details.ds-dev', el('summary', icon('code'), 'Developer details'));
      dev.addEventListener('toggle', () => { if (dev.open && dev.childElementCount === 1) dev.append(renderValue({ id: row.id, units: row.units, ...(row.label !== undefined ? { label: row.label } : {}) })); });
      body.append(dev);
      const moveOut = el('button.ds-btn', { type: 'button', disabled: row.units === 0, onclick: () => move.open(row.id) }, icon('send'), 'Move units');
      const remove = el('button.ds-btn.ghost', { type: 'button', id: 'bin-delete', 'data-write': '', disabled: !sub().canSubmit }, icon('trash'), 'Delete');
      remove.addEventListener('click', async () => {
        if (!(await confirmInPlace(remove, { message: row.units ? `Delete ${binName(row)} and its ${row.units} ${plural(row.units)}?` : `Delete ${binName(row)}?`, confirmLabel: 'Delete' }))) return;
        if (await dryRunThen('deleteBin', { id: row.id, expectedUnits: row.units })) {
          bin.close();
          toast(`Deleted ${binName(row)}`, { undo: () => void command('addBin', { id: row.id, units: row.units }) });
        }
      });
      sheet.footer.append(moveOut, remove);
    };
    paint();
    return { update: paint };
  },
});
const moveItem = (t: TransferRow) => el('li', el('a', { href: bin.href(t.from) }, el('span.qty', `${t.units}`), el('span.route', `${t.from} → ${t.to}`), el('span.sub', `${t.units} ${plural(t.units)} moved`)));

// ───────────────────────────────────────── move units
const move = mountSheet({
  path: '/move',
  title: () => 'Move units',
  render(id, body, sheet) {
    sheet.setSubtitle('Counts are checked when the move lands, so nothing is double-counted.');
    const names = () => stock().map(row => ({ value: row.id, label: `${binName(row)} · ${row.units} ${plural(row.units)}` }));
    const moveDraft = read<{ from?: string; to?: string; units?: string }>('move', {});
    const form = el('form', { id: 'transfer', novalidate: true });
    const fromBox = el('div.ds-field'), toBox = el('div.ds-field');
    const from = mountSmartInput(fromBox, { id: 'from', label: 'From', required: true, placeholder: 'Pick a bin', field: 'from', providers: [localSuggestions(names)], value: id !== 'new' ? id : moveDraft.from ?? '', onInput: () => { remember(); paintPreview(); } });
    const to = mountSmartInput(toBox, { id: 'to', label: 'To', required: true, placeholder: 'Pick a bin', field: 'to', providers: [localSuggestions(() => names().filter(n => n.value !== from.input.value))], value: moveDraft.to ?? '', onInput: () => { remember(); paintPreview(); } });
    const units = el('input.ds-input', { id: 'units', type: 'number', min: 1, max: 1000000, inputmode: 'numeric', value: moveDraft.units ?? '1', 'aria-label': 'Units to move' });
    const all = el('button.ds-chip', { type: 'button', onclick: () => { const src = findBin(from.input.value); if (src) { units.value = String(src.units); units.dispatchEvent(new Event('input')); } } }, 'All');
    units.addEventListener('input', () => { remember(); paintPreview(); });
    const preview = el('div.preview', { 'aria-live': 'polite' });
    // Kept for keyboard users and scripts: copies the counts the move will expect (the move does this by itself too).
    const review = el('button.ds-btn.ghost.sm', { type: 'button', id: 'review-balances' }, icon('refresh'), 'Use the current counts');
    review.addEventListener('click', () => paintPreview(true));
    const submit = el('button.ds-btn', { type: 'submit', 'data-write': '', disabled: !sub().canSubmit }, icon('send'), 'Store transfer locally');
    form.append(fromBox, toBox, el('div.ds-field', el('label', { for: 'units' }, 'How many'), el('div.row', stepper(units, 'units'), all)), preview, el('div.row', submit, review));
    body.append(form);
    function remember(): void { save('move', { from: from.input.value, to: to.input.value, units: units.value }); }
    let reviewed: { from: string; to: string; expectedSource: number; expectedDestination: number } | null = null;
    function paintPreview(fresh = false): void {
      const src = findBin(from.input.value), dst = findBin(to.input.value), n = Number(units.value) || 0;
      if (fresh || !reviewed || reviewed.from !== src?.id || reviewed.to !== dst?.id) reviewed = src && dst ? { from: src.id, to: dst.id, expectedSource: src.units, expectedDestination: dst.units } : null;
      if (submit.lastChild) submit.lastChild.textContent = n > 0 ? `Move ${n} ${plural(n)}` : 'Move';
      if (!src || !dst) { preview.replaceChildren(el('small', { style: 'grid-column:1/-1' }, 'Pick two bins to see what changes.')); return; }
      if (src.id === dst.id) { preview.replaceChildren(el('small', { style: 'grid-column:1/-1' }, 'Pick two different bins.')); return; }
      const short = n > src.units;
      preview.replaceChildren(
        el('div', el('small', binName(src)), el('b', `${src.units} → ${src.units - n}`)), icon('send'),
        el('div', el('small', binName(dst)), el('b', `${dst.units} → ${dst.units + n}`)),
        ...(short ? [el('small', { style: 'grid-column:1/-1;color:var(--ds-danger)' }, `${binName(src)} only has ${src.units}.`)] : []));
    }
    paintPreview();
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const src = findBin(from.input.value), dst = findBin(to.input.value), n = Number(units.value);
      if (!src || !dst || src.id === dst.id) { toast('Pick two different bins from the list.', { tone: 'danger' }); return; }
      if (!Number.isSafeInteger(n) || n <= 0) { toast('Move at least one unit.', { tone: 'danger' }); units.focus(); return; }
      paintPreview();
      const ok = await command('transfer', { transferId: crypto.randomUUID(), from: src.id, to: dst.id, units: n, expectedSource: reviewed!.expectedSource, expectedDestination: reviewed!.expectedDestination });
      if (ok) { save('move', {}); move.close(); toast(`Moved ${n} ${plural(n)}: ${binName(src)} → ${binName(dst)}`); }
      // Not saved: the exact move waits under Needs attention, so the sheet steps aside.
      else if (lastFailure === 'unsent') { save('move', {}); move.close(); toast('Not saved yet. It’s waiting under Needs attention.', { tone: 'danger' }); }
    });
    if (id === 'new') from.focus?.(); else to.focus?.();
  },
});

// ───────────────────────────────────────── system sheets (parked parts)
const SYSTEM: Record<string, [string, string, string]> = {
  devices: ['Devices & access', 'Who can open this inventory, and on which devices.', '#devices'],
  forks: ['Versions & forks', 'Try changes on a copy, then bring them back.', '#forks'],
  diagnostics: ['Diagnostics', 'A snapshot of how this device is doing. Share it when asking for help.', '#diagnostics-slot'],
  proposals: ['Proposals & conflicts', 'Changes waiting for someone’s OK, and edits that crossed.', '#proposals-panel'],
  recovery: ['Backup contacts', 'People who can help you get back in if you lose every device.', '#recovery-mount'],
  developer: ['Developer tools', 'Look up any change by ID, change the table, grant access, replay.', '#developer'],
};
let autoOpenedDevices = false;
const system = mountSheet({
  onClose(id) { if (id === 'devices') autoOpenedDevices = false; },
  path: '/system', title: id => SYSTEM[id]?.[0] ?? 'Not found',
  render(id, body, sheet) {
    const node = SYSTEM[id] ? $(SYSTEM[id][2]) : null;
    if (!node) { body.append(emptyState({ icon: 'search', title: 'Nothing here', body: 'This link points to a part of the app that doesn’t exist.' })); return; }
    sheet.setSubtitle(SYSTEM[id][1]);
    if (id === 'developer') renderGranteePicks();
    if (id === 'proposals' || id === 'recovery') void refreshReviewPanels();
    body.append(node);
    return () => $('#parking')?.append(node);
  },
});
function renderGranteePicks(): void {
  const picks = (admissionState?.members ?? []).filter(m => m.publicKey && m.publicKey !== me);
  $('#grantee-picks')?.replaceChildren(...picks.map(m => chip(m.label && !/^browser device$/i.test(m.label) ? m.label : `${m.subject === 'agent' ? 'Agent' : 'Device'} ${m.publicKey!.slice(0, 6)}`,
    { icon: m.subject === 'agent' ? 'sparkle' : 'user', onClick: () => { ($('#sql-grantee') as HTMLInputElement).value = m.publicKey!; } })));
}

// ───────────────────────────────────────── rendering
// The latest submission state (set synchronously by createSubmissionState before `submission` exists).
let submissionState: SubmissionViewState | null = null;
let outboxSignature = '';
const sub = (): SubmissionViewState => submissionState ?? {};
const submission = createSubmissionState((state: SubmissionViewState) => {
  submissionState = state;
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-write]')) button.disabled = !state.canSubmit;
  ($('#inspect') as HTMLButtonElement).disabled = !state.canInspect;
  ($('#retry') as HTMLButtonElement).disabled = !state.canRetry;
  $('#submission-status')!.textContent = state.message ?? '';
  renderConnection(); renderOutbox();
});
const opIdInput = $('#op-id') as HTMLInputElement;
submission.update({ selected: opIdInput.value = read('selected-operation', ''), pending: intents[opIdInput.value] ?? null });

function render(value: InventorySnapshot): void {
  snapshot = value; stale = value.stale === true; if (!stale) viewError.hidden = true;
  const v = value.value;
  collection.setItems(v.stock);
  labelBox.hidden = !v.hasLabel;
  renderSummary();
  $('#schema')!.textContent = v.columns.length ? `Columns: ${v.columns.join(', ')}. Tables: ${v.catalog.map(item => item.name).join(', ')}.` : 'Not set up yet.';
  const moves = v.transfers.slice(-8).reverse();
  movesList.replaceChildren(...moves.map(moveItem)); movesEmpty.hidden = moves.length > 0;
  bin.refresh?.();
  void refreshReviewPanels();
}
function renderSummary(): void {
  if (!snapshot || (stale && !snapshot.stale)) return;
  const rows = snapshot.value.stock, sync = syncState(syncStatus, { stale }), zero = zeroRecordState(reads?.historyFor(snapshot) ?? null);
  // Zero bins claim an empty inventory only from a read begun after this device became current.
  if (rows.length === 0) {
    collection.setItems([]);
    if (zero.kind !== 'empty') collection.element.querySelector('.ds-empty')?.replaceWith(emptyState({
      icon: zero.kind === 'unknown' ? 'offline' : 'cloud',
      title: zero.kind === 'joining' ? 'Waiting to join' : zero.kind === 'unknown' ? 'Offline for now' : 'Fetching bins…', body: zero.text,
    }));
  }
  const total = rows.reduce((sum, row) => sum + row.units, 0);
  const counts = rows.length === 0 && zero.kind !== 'empty' ? zero.text : `${rows.length} ${rows.length === 1 ? 'bin' : 'bins'} · ${total.toLocaleString()} total units`;
  shell.setSubtitle(!stale && sync.text ? `${counts} · ${sync.text}` : stale ? `${counts} · refreshing` : counts);
  // Machine-readable for test and chaos harnesses; people read the subtitle.
  Object.assign($('#summary')!.dataset, { sync: sync.kind, snapshot: snapshot.revision?.digest?.slice(0, 12) ?? '', current: String(!stale), bins: String(rows.length), units: String(total) });
}
function renderConnection(): void {
  let text = '', tone: string | null = null, needsAccess = false;
  if (openError) { text = `Couldn’t open your inventory: ${openError}. Nothing is lost; try again.`; tone = 'danger'; }
  else if (retryNotice) { text = retryNotice; tone = 'warn'; }
  else if (lastStatus && !lastStatus.canAuthor) {
    needsAccess = true; tone = 'warn';
    text = admissionState?.phase === 'removed' ? 'This browser was removed from the inventory.'
      : admissionState?.phase === 'waiting-approval' ? 'Waiting for an owner to approve this browser.'
      : sub().readOnly ? 'You can see this inventory, but not change it.' : 'This browser isn’t part of the inventory yet.';
  }
  else if (lastStatus?.awaitingKeys) { needsAccess = true; tone = 'warn'; text = 'Waiting for this inventory’s key. Changes you save stay on this device and are sent once it arrives.'; }
  connectionStatus.textContent = text;
  // Machine-readable for test and chaos harnesses: who may write, peers, database phase.
  Object.assign(connectionStatus.dataset, { ready: openError || !lastStatus ? '' : lastStatus.canAuthor ? 'author' : sub().readOnly ? 'read' : '',
    peers: String(lastStatus?.connectedPeers ?? 0), database: String(lastStatus?.database ?? '') });
  connectionBanner.hidden = !tone; connectionBanner.dataset.tone = tone ?? ''; accessButton.hidden = !needsAccess; reconnect.hidden = !openError;
}
function renderOutbox(): void {
  const entries = Object.entries(attention).filter(([id]) => intents[id]);
  // Rebuild only when the list changed (a button is never swapped out mid-click); availability updates in place.
  for (const button of outboxList.querySelectorAll<HTMLButtonElement>('[data-retry]')) button.disabled = !sub().canSubmit;
  const signature = entries.map(([id, a]) => `${id}|${a.kind}|${a.text}`).join('\n');
  if (signature === outboxSignature) return;
  outboxSignature = signature;
  outboxList.replaceChildren(...entries.map(([id, a]) => {
    const intent = intents[id];
    const retry = el('button.ds-btn.sm', { type: 'button', dataset: { retry: id }, disabled: !sub().canSubmit, onclick: () => void command(intent.command, intent.input, intent) }, icon('refresh'), 'Try again');
    const fix = intent.command === 'transfer' ? el('button.ds-btn.secondary.sm', { type: 'button', onclick: () => { save('move', { from: intent.input.from, to: intent.input.to, units: String(intent.input.units) }); forget(id); move.open(String(intent.input.from)); } }, icon('edit'), 'Review') : null;
    const dismiss = el('button.ds-btn.ghost.sm', { type: 'button', dataset: { dismiss: id }, 'aria-label': 'Dismiss', onclick: () => forget(id) }, icon('close'));
    return el('li', { dataset: { operationId: id, state: a.kind } }, el('span.what', describe(intent)), el('span.why', a.text), el('span.acts', a.kind === 'unsent' ? retry : fix ?? retry, dismiss));
  }));
  outbox.hidden = !entries.length;
}
function flag(id: string, kind: string, text: string): void { attention[id] = { kind, text }; save('attention', attention); renderOutbox(); }
function forget(id: string): void { delete attention[id]; save('attention', attention); renderOutbox(); }

// ───────────────────────────────────────── commands
function show(inspection: OperationInspection): void {
  submission.update({ observed: inspection });
  const pendingText = inspection.pending ? (typeof inspection.pending === 'string' ? inspection.pending : inspection.pending.reason) : '';
  const exact = `Operation ${inspection.operationId}\nOp ID ${inspection.opId ?? ''}\nStored locally: ${inspection.stored}\nMaterialized locally: ${inspection.materialized ? inspection.materialized.outcome + (inspection.materialized.rejectionCode ? ` (${inspection.materialized.rejectionCode})` : '') + ' — revisable' : inspection.excluded ? 'not executed — excluded by verified author-time evidence' : 'pending'}\nFinalized: ${inspection.finalized}\nExcluded: ${inspection.excluded}\n${pendingText ? `Waiting for ${pendingText}` : ''}`;
  const m = inspection.materialized;
  const step = (state: string, title: string, note: string | null) => el('li', { dataset: { state } }, el('span.mark', state === 'done' ? '✓' : state === 'bad' ? '✕' : '…'), el('span', el('b', title), note ? el('small', note) : null));
  $('#result')!.replaceChildren(el('ol.op-steps', { 'aria-label': 'Where this change is' },
    step(inspection.stored ? 'done' : 'wait', inspection.stored ? 'Saved on this device' : 'Not saved here yet', inspection.stored ? 'It survives reloads and going offline.' : null),
    step(m ? (m.outcome === 'accepted' ? 'done' : 'bad') : inspection.excluded ? 'bad' : 'wait',
      m ? (m.outcome === 'accepted' ? 'Applied here' : 'Turned down here') : inspection.excluded ? 'Left out: it arrived after those edits were made final' : 'Waiting to apply',
      m ? (m.outcome === 'accepted' ? 'Can still change if an earlier edit arrives later.' : rejection(m.rejectionCode ?? undefined)) : null),
    step(inspection.finalized ? 'done' : 'wait', inspection.finalized ? 'Final' : 'Not final', inspection.finalized ? 'It can no longer be revised.' : 'Most pages never need this; see History checks.')),
    ...(pendingText ? [el('p.status-line', `Waiting for ${pendingText}.`)] : []),
    el('details', el('summary', 'Exact record'), el('pre.dev-pre', exact)));
  if (intents[inspection.operationId]) {
    if (inspection.materialized?.outcome === 'rejected') flag(inspection.operationId, 'rejected', rejection(inspection.materialized.rejectionCode ?? undefined));
    else if (inspection.excluded) flag(inspection.operationId, 'late', 'This change arrived too late to count. Review it and send it again.');
    else if (inspection.stored && attention[inspection.operationId]?.kind === 'unsent') forget(inspection.operationId);
  }
}
function stopOperationObservation(): void { operationView?.close(); operationView = undefined; observedOperationId = undefined; }
function observeSelectedOperation() {
  const id = opIdInput.value;
  if (operationView && observedOperationId === id) return operationView;
  stopOperationObservation(); if (!session || !id) return;
  observedOperationId = id;
  operationView = createOperationView(session, { operationId: id,
    onChange({ inspection }) {
      if (id !== opIdInput.value) return;
      if (inspection) show(inspection);
      else { submission.update({ observed: null }); $('#result')!.textContent = 'No change with this ID is stored on this device. If it was yours and the reply was lost, send it again from Needs attention.'; }
    }, onError(error) { if (id === opIdInput.value) report(error); } });
  return operationView;
}
async function inspect(): Promise<void> { await observeSelectedOperation()?.refresh(); }
const report = (error: unknown): void => { $('#result')!.textContent = (error as Error)?.message ?? String(error); };
let lastFailure: string | null = null;
async function command(name: string, input: Record<string, unknown> | null, intent: PendingIntent | undefined = undefined): Promise<boolean> {
  lastFailure = null;
  if (!session) { toast('Your inventory is still opening. Try again in a moment.'); return false; }
  const done = submission.begin(intent ? 'retry' : 'submit');
  try {
    if (!intent) {
      const authorTime = ($('#author-time') as HTMLInputElement | null)?.value;
      if (authorTime && !/^(?:0|[1-9][0-9]{0,18})$/.test(authorTime)) throw Error('Author time must be a whole number of milliseconds');
      intent = { operationId: crypto.randomUUID(), command: name, input: input ?? {}, ...(authorTime ? { authorTimestampMs: authorTime } : {}) };
      intents[intent.operationId] = intent;
      for (const old of Object.keys(intents).slice(0, -MAX_INTENTS)) if (!attention[old]) delete intents[old];
      save('intents', intents);
    }
    opIdInput.value = intent.operationId; save('selected-operation', intent.operationId); submission.update({ selected: intent.operationId, pending: intent, observed: null });
    const retained = await session.operations.get(intent.operationId);
    const operation = retained ? await session.operations.retry(intent.operationId) : await session.command(intent.command, intent.input, { operationId: intent.operationId, ...(intent.authorTimestampMs ? { authorTimestampMs: BigInt(intent.authorTimestampMs) } : {}) });
    diagnostics.update({ lastStoredOperationId: intent.operationId });
    const inspection = await operation!.inspect();
    show(inspection); observeSelectedOperation();
    if (inspection.materialized?.outcome === 'rejected') { lastFailure = 'rejected'; toast(rejection(inspection.materialized.rejectionCode ?? undefined), { tone: 'danger' }); return false; }
    forget(intent.operationId);
    return true;
  } catch (error) {
    $('#result')!.textContent = submission.failure(error as { readonly message?: string }, intent);
    lastFailure = 'unsent';
    if (intent) flag(intent.operationId, 'unsent', `Not saved yet: ${(error as Error).message ?? error}. Your change is kept here.`);
    return false;
  } finally { done(); }
}
// A delete is destructive: dry-run it against the current local state first (`session.simulate` signs, stores and
// sends nothing). A refused dry run is explained and nothing is authored; an accepted one is only a local preview,
// so the signed delete keeps its own author-time precondition.
async function dryRunThen(name: string, input: Record<string, unknown>): Promise<boolean> {
  if (typeof session?.simulate === 'function') {
    const preview = await session.simulate({ updates: [applicationCommand(definition.commands[name], input)] });
    const rejected = preview.outcomes.find(outcome => outcome.outcome === 'rejected');
    if (rejected) {
      const code = rejected.reason ?? undefined;
      toast(`${rejection(code)} Nothing was changed.`, { tone: 'danger' });
      $('#result')!.textContent = `Dry run rejected (${code ?? 'rejected'}). Nothing was signed.`;
      return false;
    }
  }
  return command(name, input);
}
let panelRefreshToken = 0;
async function refreshReviewPanels(): Promise<void> {
  if (!session) return;
  const token = ++panelRefreshToken;
  try {
    const [proposals, conflicts] = await Promise.all([listPendingProposals(session, 'proposals').catch(() => []), listUnresolvedConflicts(session, 'inventory').catch(() => [])]);
    if (token !== panelRefreshToken) return;
    $('#proposals-list')!.replaceChildren(...proposals.map(item => renderProposalCard(session!, item as unknown as Parameters<typeof renderProposalCard>[1], { workflowTopic: 'proposals', onResolved: () => { void live?.refresh(); void refreshReviewPanels(); } })));
    $('#conflicts-list')!.replaceChildren(...conflicts.map(entry => {
      const dismiss = el('button.ds-btn.secondary.sm', { type: 'button' }, 'Dismiss');
      dismiss.addEventListener('click', async () => {
        dismiss.disabled = true;
        try { const result = await resolveConflictEntry(session!, { sqlTopic: 'inventory', opId: entry.opId, resolution: 'dismissed' }); if (!result.ok) throw Error(result.reason ?? 'The dismissal was refused'); await refreshReviewPanels(); }
        catch (error) { toast((error as Error).message ?? String(error), { tone: 'danger' }); dismiss.disabled = false; }
      });
      return el('div.banner', icon('alert'), el('p', `Two edits crossed: ${entry.code || 'changed at the same time'}.`), dismiss);
    }));
    const propStatus = $('#proposals-status')!;
    propStatus.textContent = proposals.length || conflicts.length
      ? `${proposals.length} waiting for review · ${conflicts.length} crossed ${conflicts.length === 1 ? 'edit' : 'edits'}` : 'Nothing waiting for review.';
    propStatus.hidden = !proposals.length && !conflicts.length;
    if (!proposals.length && !conflicts.length) $('#proposals-list')!.replaceChildren(emptyState({ icon: 'inbox', title: 'Nothing waiting for review',
      body: 'When your agent suggests changes (say, recounting a shelf), they wait here for your OK before anything changes. Edits that crossed show up here too.' }));
    await mountPageRecovery($('#recovery-mount')!, (name, ...args) => session!.extensions.call(name, args), { onRecovered: () => void live?.refresh() }).catch(() => {});
  } catch { /* optional panels may not be materialized yet */ }
}
async function saveOffline(): Promise<void> {
  try {
    const value = await window.tendril.publication.saveOffline();
    toast('Ready offline: this inventory now opens without a connection.');
    const offlineStatus = $('#offline-status');
    if (offlineStatus) offlineStatus.textContent = `Offline ready: publication ${value.id}.`;
  } catch (error) { toast(`Couldn’t save for offline use. ${(error as Error).message}`, { tone: 'danger' }); }
}
$('#inspect')!.addEventListener('click', () => void inspect().catch(report));
$('#retry')!.addEventListener('click', () => void (async () => {
  const id = opIdInput.value, intent = intents[id];
  if (intent) return command(intent.command, intent.input, intent);
  const operation = await session!.operations.retry(id);
  diagnostics.update({ lastStoredOperationId: operation!.operationId });
  show(await operation!.inspect());
  observeSelectedOperation();
})().catch(report));
opIdInput.addEventListener('input', () => { const id = opIdInput.value; save('selected-operation', id); submission.update({ selected: id, pending: intents[id] ?? null, observed: null }); observeSelectedOperation(); });
$('#add-labels')!.addEventListener('click', () => void command('addLabels', null));
$('#initialize')!.addEventListener('click', () => void command('initialize', null));
$('#sql-grant')!.addEventListener('click', () => {
  const key = ($('#sql-grantee') as HTMLInputElement).value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key) && !isSigningPublicKeyHex(key)) { toast('Pick someone above, or paste their complete device key.', { tone: 'danger' }); return; }
  void command('grantBinWrites', { publicKey: key }).then(ok => { if (ok) toast('They can change counts now.'); });
});
renderOutbox();

// Stale-while-revalidate first paint: this device's last snapshot, before the Worker opens.
void persistedSnapshot(viewKey, profileId).then(saved => { if (saved && !live?.snapshot) try { render(saved as InventorySnapshot); } catch { /* repainted by the live view */ } });
try {
  attachment = await openBrowserOwner({
    workerUrl: new URL('./worker.mjs', import.meta.url), profileId, applicationId: configuration.applicationId, configuration,
    context: { viewId }, timeoutMs: 30_000,
    // Transient failures (host unreachable, 429, 5xx, timeouts) retry by themselves.
    onRetry: ({ delayMs }) => { retryNotice = `Can’t reach the server. Trying again in ${Math.ceil(delayMs / 1000)} s; your drafts stay on this device.`; renderConnection(); },
  });
  retryNotice = '';
  session = attachment.session; me = session.identity.publicKey;
  reads = currentSnapshotReads(session);
  setIdentityResolver(key => {
    if (key === me) return { name: 'You' };
    const m = admissionState?.members?.find(x => x.publicKey?.toLowerCase() === key);
    return m ? { name: m.label && !/^browser device$/i.test(m.label) ? m.label : undefined, kind: m.subject === 'agent' ? 'agent' : 'person' } : null;
  });
  syncStatus = (session.status ?? null) as SessionStatus | null; lastStatus = session.status as SessionStatus;
  submission.update({ attached: true });
  shell.bindSession(session, { stale: () => stale });
  session.onStatus(status => {
    const typed = status as SessionStatus;
    const syncChanged = syncState(typed).kind !== syncState(syncStatus).kind; syncStatus = typed; lastStatus = typed;
    const historyChanged = reads!.updateHistory(typed.extensions?.history ?? null);
    const currentReads = reads;
    if (historyChanged && typed.extensions?.history === 'current' && live && currentReads) void currentReads.refresh(live as Parameters<typeof currentReads.refresh>[0]).then(renderSummary).catch(() => {});
    if (syncChanged || historyChanged) renderSummary(); submission.application(typed);
    diagnostics.update({ localOwnerStatus: 'open', sessionStatus: { phase: typed.phase, canAuthor: typed.canAuthor, connectedPeers: typed.connectedPeers } });
    renderConnection();
  });
  stopAdmission = session.extensions?.subscribe?.(raw => {
    const message = raw as { topic?: string; state?: AdmissionState } | null | undefined;
    if (message?.topic === 'admission' && message.state) { admissionState = message.state; submission.admission(admissionState); renderConnection(); }
  });
  void session.extensions?.call?.('admission.state', []).then(next => { if (next) { admissionState = next as AdmissionState; submission.admission(admissionState); renderConnection(); } }).catch(() => {});

  window.tendril.application.install(createApplicationBackend(session as unknown as Parameters<typeof createApplicationBackend>[0]) as unknown as Parameters<typeof window.tendril.application.install>[0]);
  window.tendril.signals.install(session.signals as unknown as Parameters<typeof window.tendril.signals.install>[0]);
  window.tendril.transport.install(session);
  telemetry = mountDevTelemetry({ session, runtime: window.tendril });
  unregisterFlush = registerLifecycleFlush(() => telemetry!.sendSnapshot());
  devices = mountDevices({ root: $('#devices'), session, pageUrl: configuration.page_url, storage, configuration, onAttention: () => { if (!document.querySelector('dialog[open] #devices')) { autoOpenedDevices = true; system.open('devices'); } },
    onAttentionEnd: () => { if (autoOpenedDevices && document.querySelector('dialog[open] #devices')) { autoOpenedDevices = false; system.close(); } } });
  pageForks = mountPageForks({ root: $('#forks'), session, configuration: configuration as Parameters<typeof mountPageForks>[0]['configuration'] });
  const onViewError = (error: unknown): void => {
    stale = true; viewError.hidden = false;
    viewError.replaceChildren(icon('alert'), el('p', 'Couldn’t refresh the inventory. What you see may be out of date; you can keep making changes.', el('small', (error as Error)?.message ?? String(error))),
      el('button.ds-btn.sm.secondary', { type: 'button', onclick: () => void live?.refresh() }, icon('refresh'), 'Try again'));
    shell.setSubtitle(snapshot ? `${snapshot.value.stock.length} bins · not current` : 'Not loaded yet');
    if (!snapshot) collection.setItems([]);
  };
  const createdLive = createLiveView(reads as unknown as Parameters<typeof createLiveView>[0], deriveInventory as (view: unknown) => Promise<InventoryValue>, { watchTopics: ['inventory'], onError: onViewError });
  live = createdLive;
  createdLive.subscribe(next => { void savePersistedSnapshot(viewKey, profileId, next); render(next as InventorySnapshot); });
  try { await createdLive.ready({ timeoutMs: 30_000 }); } catch (error) { onViewError(error); }
  window.tendril.ready();
  // Retained intents from an earlier visit: check each one's fate once.
  for (const [id, intent] of Object.entries(intents)) {
    if (!attention[id] && id !== opIdInput.value) continue;
    void session.operations.get(id).then(op => (op ? op.inspect().then(show) : intent && flag(id, 'unsent', 'Not saved yet. Your change is kept here.'))).catch(() => {});
  }
  if (opIdInput.value) void inspect().catch(report);
} catch (error) {
  openError = (error as Error).message ?? String(error); renderConnection();
  collection.setError({ title: 'Couldn’t open your inventory', detail: 'Nothing is lost. This is usually a hiccup; try again.', retry: () => location.reload() });
}
let shutDown = false;
function shutdown(): void { if (shutDown) return; shutDown = true; stopOperationObservation(); telemetry?.close(); unregisterFlush?.(); live?.close(); stopAdmission?.(); devices?.close(); pageForks?.close(); void attachment?.detach().catch(() => {}); }
window.addEventListener('pagehide', event => { stopOperationObservation(); if (event.persisted) void attachment?.suspend().catch(report); else shutdown(); });
// A removal wipe (or "Sign out and remove") replaces this document: stop every view and listener first.
window.tendril?.local?.onClose?.(shutdown);
// Resume re-sends status and one change notice, so the live view re-derives by itself.
window.addEventListener('pageshow', event => { if (event.persisted) void attachment?.resume().then(() => { observeSelectedOperation(); }).catch(report); });
