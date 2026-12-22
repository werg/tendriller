// Trust and provenance on the Desktop: a badge on every result a visitor sees, Verify with real
// progress, "Where from?" for a file or a command, a file's history, the "What my browser did"
// panel, and whether builds of one recipe agree. The words and guards are the kit's
// (`@tendriller/kit/helpers/trust`); this module only renders them with the design system.
//
// A terminal command's result is one fact: its badge reads that fact's own attestation
// (`demand.factAttestation(factId)`), Verify runs that fact's steps again (`demand.verify({ factId })`,
// with the fuel it used), and a proved one offers "Check the proof again" (`demand.checkProof`).
//
// Lazy: nothing here reads anything until a surface is shown or clicked. The badge strip of a
// terminal reads its window's attestation when the window shows a new result; provenance, a file's
// history and the costs panel read only when opened, and the panel stops reading when it closes.
// Display never waits on verification: a result shows at once, and its badge improves later.

import { badge, button, openDialog, announce, toast } from './desktop-design.mjs';
import { buildMatch, checkProofSummary, describeReads, explainCosts, formatBytes, progressText, resultFact, resultMoment, runCheckProof, runVerify, trustBadge, verifySummary, windowWork } from '@tendriller/kit/helpers/trust';
import { formatDeepLink } from '@tendriller/kit/helpers/deep-link';
import { guestName } from './guest-name.mjs';
import { registerTourStep } from './tour.mjs';

/** @import { TrustBadge, KeyName, VerifyRun, ProofCheck, CostSnapshot } from '@tendriller/kit/helpers/trust' */
/** @typedef {NonNullable<Parameters<typeof runVerify>[0]>} VerifyInput the Verify backend `runVerify` takes */
/** @typedef {Parameters<typeof runCheckProof>[0]} CheckProof */
/** What made a result: an OS run, a journal line or a file's provenance (provenance.mjs). @typedef {{ command?: string | null, cwd?: string | null, user?: string | null, author?: string | null, atMs?: number | null, exitCode?: number | null, opId?: unknown, factId?: unknown, source?: string | null, path?: string, version?: number | null, reads?: unknown, readsOver?: number | null }} ProvenanceRecord */
/** One write of a file, as `fileHistory` lists it. @typedef {{ command?: string | null, user?: string | null, atMs?: number | null, exitCode?: number | null }} HistoryRow */
/** What a command read, from its OS run. @typedef {{ reads: Parameters<typeof describeReads>[0], readsOver: number | null }} RunReads */
/** A shared terminal's journal row. @typedef {{ operationId: string, opId?: string | null, factId?: unknown, command?: { cmd?: string, cwd?: string | null } | null, user?: string | null, by?: string | null, at?: number | null, result?: { exitCode?: number | null } | null }} TerminalRow */
/** An open shared window and what its steps are attested on. @typedef {{ id: string, title: string, target?: import('@chronolog/peer-session').DemandTarget | null }} TrustWindow */
/** @typedef {(row: TerminalRow, checking?: boolean) => TrustBadge | Promise<TrustBadge>} RowBadge */

/** Sent on the document when a Verify finishes, with the run (`runVerify`'s answer) as `detail`. */
export const TRUST_VERIFIED_EVENT = 'trust:verified';

/** A name for a device key: "you" for this device, else its guest name ("Calm Otter 3f"), as others see it. */
export function keyName(/** @type {unknown} */ key, /** @type {{ me?: string | null }} */ { me = null } = {}) {
  if (typeof key !== 'string' || !key) return 'someone';
  if (me && key === me) return 'you';
  return /^[0-9a-f]{64,}$/iu.test(key) ? guestName(key.slice(0, 4)) ?? key.slice(0, 8) : key.slice(0, 24);
}

// The tour's "Verify it yourself": done only when this browser's own check of a signed result
// finishes (it ran steps again, or found every step already ran here), never on a timer.
registerTourStep({
  id: 'verify', order: 45, title: 'Verify it yourself',
  body: 'Results others signed show at once, marked "not checked". Open "Who ran what" under the shared terminal, pick a result, and press Verify: your browser runs it again and compares.',
  available: ctx => Boolean(ctx.state().shellLast),
  run: ctx => ctx.openScene('terminal'),
  done: (_ctx, signal) => new Promise(/** @param {(value?: void) => void} resolve */ (resolve, reject) => {
    const doc = globalThis.document;
    const onVerified = (/** @type {Event} */ event) => { if (['matched', 'overturned', 'nothing'].includes(/** @type {CustomEvent<VerifyRun | undefined>} */ (event).detail?.outcome ?? '')) { stop(); resolve(); } };
    const stop = () => { doc.removeEventListener(TRUST_VERIFIED_EVENT, onVerified); signal?.removeEventListener?.('abort', aborted); };
    const aborted = () => { stop(); reject(signal?.reason ?? new Error('aborted')); };
    doc.addEventListener(TRUST_VERIFIED_EVENT, onVerified);
    signal?.addEventListener?.('abort', aborted, { once: true });
  }),
});

const STYLE = `
.trust-strip { display: flex; align-items: center; gap: var(--os-space-2); padding: var(--os-space-1) var(--os-space-2); border-top: 1px solid var(--os-line); font-size: var(--os-text-sm); color: var(--os-muted); min-height: 30px; }
.trust-strip[hidden] { display: none; }
.trust-strip .trust-latest { flex: 1; min-width: 0; display: flex; align-items: center; gap: var(--os-space-2); overflow: hidden; }
.trust-strip .trust-what { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--os-font-mono); }
.trust-list { list-style: none; margin: 0; padding: 0; display: grid; gap: var(--os-space-1); max-height: min(50vh, 420px); overflow: auto; }
.trust-list button.trust-row { all: unset; box-sizing: border-box; width: 100%; display: grid; grid-template-columns: 1fr auto; gap: var(--os-space-1) var(--os-space-2); padding: var(--os-space-2); border-radius: var(--os-r-sm); cursor: pointer; }
.trust-list button.trust-row:hover { background: var(--os-hover); }
.trust-list button.trust-row:focus-visible { outline: 2px solid var(--os-focus); outline-offset: 1px; }
.trust-row code { font-family: var(--os-font-mono); overflow-wrap: anywhere; color: var(--os-ink); }
.trust-row small { grid-column: 1 / -1; color: var(--os-muted); }
.trust-facts { display: grid; grid-template-columns: max-content 1fr; gap: var(--os-space-1) var(--os-space-3); margin: 0 0 var(--os-space-3); }
.trust-facts dt { color: var(--os-muted); }
.trust-facts dd { margin: 0; overflow-wrap: anywhere; }
.trust-facts code { font-family: var(--os-font-mono); }
.trust-detail { color: var(--os-muted); margin: var(--os-space-2) 0; }
.trust-actions { display: flex; flex-wrap: wrap; gap: var(--os-space-2); align-items: center; margin-top: var(--os-space-2); }
.trust-progress { font-size: var(--os-text-sm); color: var(--os-muted); margin: var(--os-space-2) 0 0; min-height: 1.2em; }
.trust-work-sentence { font-size: var(--os-text-md); margin: 0 0 var(--os-space-3); }
.trust-work-figures { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: var(--os-space-2); margin: 0 0 var(--os-space-3); }
.trust-work-figures div { background: var(--os-surface-2); border-radius: var(--os-r-sm); padding: var(--os-space-2); }
.trust-work-figures b { display: block; font-size: var(--os-text-lg); color: var(--os-ink); }
.trust-work-figures span { font-size: var(--os-text-xs); color: var(--os-muted); }
`;

function installStyle(/** @type {Document} */ doc) {
  if (doc.getElementById('trust-ui-style')) return;
  const style = doc.createElement('style');
  style.id = 'trust-ui-style';
  style.textContent = STYLE;
  doc.head.append(style);
}

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {Document} doc
 * @param {K} tag
 * @param {Partial<HTMLElementTagNameMap[K]>} [props]
 * @param {(Node | string | null | undefined)[]} [children]
 */
const el = (doc, tag, props = {}, children = []) => {
  const node = doc.createElement(tag);
  Object.assign(node, props);
  node.append(.../** @type {(Node | string)[]} */ (children.filter(c => c !== null && c !== undefined)));
  return node;
};

/** A badge node for `b` (a `trustBadge` result): its tone, text and, on hover and to screen readers, its detail. */
export function trustBadgeNode(/** @type {TrustBadge} */ b, { doc = document } = {}) {
  const node = badge(b.text, b.tone, { title: b.detail, doc });
  node.dataset.trust = b.state;
  return node;
}

/** "14:03:12" today, else "Dec 12, 14:03". */
export function whenText(/** @type {number | null | undefined} */ ms, now = Date.now()) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return 'unknown time';
  const d = new Date(ms);
  return new Date(now).toDateString() === d.toDateString() ? d.toLocaleTimeString()
    : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/**
 * Verify, with progress and a plain answer, in `host`: a button that re-runs the target's signed
 * steps in this browser (`verify()`), shows the counters as they move, and says what it found.
 * `onDone(run)` lets the caller refresh its badge.
 * @param {{ verify: VerifyInput['verify'], costs?: VerifyInput['costs'], evidence?: VerifyInput['evidence'], signer?: string | null, name?: KeyName, onDone?: (run: VerifyRun) => unknown, doc?: Document }} options
 */
export function verifyControl({ verify, costs, evidence, signer, name, onDone = () => {}, doc = document }) {
  const progress = el(doc, 'p', { className: 'trust-progress', hidden: true });
  progress.setAttribute('aria-live', 'polite');
  const go = button('Verify', { variant: 'secondary', size: 'sm', doc, title: 'Run the signed steps again in this browser and compare', onClick: async () => {
    go.disabled = true;
    progress.hidden = false;
    announce('Checking in your browser');
    const run = await runVerify({ verify, costs, evidence, onProgress: p => { progress.textContent = progressText(p); } });
    progress.textContent = verifySummary(run, { signer, name });
    announce(progress.textContent, { assertive: run.outcome === 'overturned' || run.outcome === 'failed' });
    go.disabled = false;
    go.textContent = 'Verify again';
    doc.dispatchEvent(new CustomEvent(TRUST_VERIFIED_EVENT, { detail: run }));
    onDone(run);
  } });
  go.dataset.action = 'trust-verify';
  return { button: go, progress };
}

/**
 * "Check the proof again", hidden until the result's badge says it is proved: checks the proofs
 * behind it once more in this browser (`checkProof()`) and says whether they hold.
 * @param {{ checkProof: CheckProof, onDone?: (run: ProofCheck) => unknown, doc?: Document }} options
 */
export function checkProofControl({ checkProof, onDone = () => {}, doc = document }) {
  const progress = el(doc, 'p', { className: 'trust-progress', hidden: true });
  progress.setAttribute('aria-live', 'polite');
  const go = button('Check the proof again', { variant: 'secondary', size: 'sm', doc, title: 'Check the zero-knowledge proof behind this result once more in this browser', onClick: async () => {
    go.disabled = true;
    progress.hidden = false;
    progress.textContent = 'Checking the proof in your browser…';
    announce(progress.textContent);
    const run = await runCheckProof(checkProof);
    progress.textContent = checkProofSummary(run);
    announce(progress.textContent, { assertive: run.outcome === 'failed' || run.outcome === 'error' });
    go.disabled = false;
    onDone(run);
  } });
  go.dataset.action = 'trust-check-proof';
  go.hidden = true;
  return { button: go, progress };
}

/**
 * The "Where from?" dialog for one result: what made it (a command, a save), who signed it, when,
 * its badge, Verify, a link to that moment, and, for a file, its history (read when asked).
 *
 * - `record`: `{ command, cwd, user, atMs, exitCode, opId, factId, source, path, version }` (provenance.mjs);
 *   its moment link names `factId`, the fact that made it (`resultMoment`)
 * - `badgeOf(checking)`: resolves the current `trustBadge` for the result
 * - `verify`, `costs`, `evidence`: the Verify backend (omit `verify` for none)
 * - `checkProof()`: re-checks the proofs behind it, offered while its badge says proved (omit for none)
 * - `history()`: the file's earlier writes (provenance.mjs `fileHistory`), or null for none
 * - `reads()`: what the command read (`{ reads, readsOver }` from its OS run), read when asked
 * - `window`: the window id for the moment link; `onJump(link)` opens it (else the link navigates)
 * @param {object} options
 * @param {string} [options.title]
 * @param {ProvenanceRecord | null} options.record
 * @param {(checking?: boolean) => TrustBadge | Promise<TrustBadge>} options.badgeOf
 * @param {VerifyInput['verify'] | null} [options.verify]
 * @param {CheckProof | null} [options.checkProof]
 * @param {VerifyInput['costs']} [options.costs]
 * @param {VerifyInput['evidence']} [options.evidence]
 * @param {(() => Promise<HistoryRow[] | readonly HistoryRow[] | null>) | null} [options.history]
 * @param {(() => unknown) | null} [options.reads] resolves to `RunReads`, or null when no longer kept
 * @param {string | null} [options.window]
 * @param {((link: NonNullable<ReturnType<typeof resultMoment>>) => unknown) | null} [options.onJump]
 * @param {KeyName} [options.name]
 * @param {Document} [options.doc]
 */
export function openProvenance({ title = 'Where this came from', record, badgeOf, verify = null, checkProof = null, costs, evidence, history = null, reads = null,
  window: windowId = null, onJump = null, name = keyName, doc = document }) {
  installStyle(doc);
  const facts = el(doc, 'dl', { className: 'trust-facts' });
  const fact = (/** @type {string} */ label, /** @type {unknown} */ value, code = false) => {
    if (value === null || value === undefined || value === '') return;
    facts.append(el(doc, 'dt', { textContent: label }), el(doc, 'dd', {}, [code ? el(doc, 'code', { textContent: String(value) }) : String(value)]));
  };
  if (record?.path) fact('File', `/mnt${record.path}${Number.isSafeInteger(record.version) ? ` · version ${record.version}` : ''}`, true);
  if (record?.source === 'command' || (record?.command && !record?.path)) {
    fact('Made by', record.command, true);
    fact('In', record.cwd, true);
  } else if (record) fact('Made by', madeByText(record));
  fact('Who', record?.user ?? (record?.author ? name(record.author) : null));
  fact('When', record?.atMs ? whenText(record.atMs) : null);
  if (Number.isInteger(record?.exitCode)) fact('Ended', record?.exitCode === 0 ? 'successfully' : `with exit code ${record?.exitCode}`);

  const badgeHost = el(doc, 'div');
  const detail = el(doc, 'p', { className: 'trust-detail' });
  const proof = checkProof ? checkProofControl({ checkProof, doc, onDone: () => void refresh().catch(() => {}) }) : null;
  const show = (/** @type {TrustBadge} */ b) => {
    badgeHost.replaceChildren(trustBadgeNode(b, { doc }));
    detail.textContent = b.detail;
    if (proof) proof.button.hidden = !b.canCheckProof;
    return b;
  };
  const refresh = async (checking = false) => show(await badgeOf(checking));
  show(trustBadge({ signer: record?.user ?? null }, { name })); // At once; the real evidence replaces it.
  void refresh().catch(() => {});

  const actions = el(doc, 'div', { className: 'trust-actions' });
  /** @type {HTMLElement | null} */
  let progressEl = null;
  if (proof) actions.append(proof.button);
  if (verify) {
    const control = verifyControl({ verify: async () => { void refresh(true); return verify(); }, costs, evidence, signer: record?.user, name, doc,
      onDone: () => void refresh().catch(() => {}) });
    actions.append(control.button);
    progressEl = control.progress;
  }
  const link = resultMoment(record, { window: windowId });
  if (link) {
    const jump = el(doc, 'a', { className: 'os-btn sm ghost', textContent: 'Jump to that moment', href: formatDeepLink(link) });
    jump.dataset.action = 'trust-jump';
    if (onJump) jump.addEventListener('click', event => { event.preventDefault(); dialog.close('jump'); onJump(link); });
    actions.append(jump);
  }
  const historyHost = el(doc, 'div');
  if (reads) {
    const open = button('What it read', { variant: 'ghost', size: 'sm', doc, title: 'Every drive path the command looked up, and what it found there', onClick: async () => {
      open.disabled = true;
      historyHost.replaceChildren(el(doc, 'p', { className: 'trust-progress', textContent: 'Reading what it read…' }));
      const run = /** @type {RunReads | null} */ (await Promise.resolve().then(reads).catch(() => null));
      if (!run) { historyHost.replaceChildren(el(doc, 'p', { className: 'trust-progress', textContent: 'What it read could not be found here: the OS keeps only its latest runs.' })); return; }
      const { summary, rows } = describeReads(run.reads, { readsOver: run.readsOver });
      const list = el(doc, 'ul', { className: 'trust-list' });
      list.setAttribute('aria-label', 'Drive paths the command read');
      for (const row of rows) {
        list.append(el(doc, 'li', {}, [el(doc, 'div', { className: 'trust-row' }, [el(doc, 'code', { textContent: row.path }), el(doc, 'small', { textContent: row.text })])]));
      }
      historyHost.replaceChildren(el(doc, 'p', { className: 'trust-progress', textContent: summary }), ...(rows.length ? [list] : []));
      historyHost.dataset.trustReads = String(rows.length);
      announce(summary);
    } });
    open.dataset.action = 'trust-reads';
    actions.append(open);
  }
  if (history) {
    const open = button('History of this file', { variant: 'ghost', size: 'sm', doc, onClick: async () => {
      open.disabled = true;
      historyHost.replaceChildren(el(doc, 'p', { className: 'trust-progress', textContent: 'Reading its history…' }));
      const rows = await history().catch(() => null);
      if (!rows) { historyHost.replaceChildren(el(doc, 'p', { className: 'trust-progress', textContent: 'Its history could not be read here.' })); return; }
      historyHost.replaceChildren(rows.length ? historyList(rows, { doc }) : el(doc, 'p', { className: 'trust-progress', textContent: 'No kept command wrote this file. It was saved directly, or by a command older than the kept history.' }));
      announce(`${rows.length} versions listed`);
    } });
    open.dataset.action = 'trust-history';
    actions.append(open);
  }
  const { dialog, closed } = openDialog({ title, body: [facts, badgeHost, detail, actions, ...(progressEl ? [progressEl] : []), ...(proof ? [proof.progress] : []), historyHost], doc });
  dialog.dataset.trustDialog = 'provenance';
  return { dialog, closed };
}

/**
 * "Made by" for a result that names no command. A drive entry whose last write is not a kept OS run
 * (provenance.mjs `source: 'direct'`) was a direct save, or a command older than the results the OS
 * keeps: the entry cannot tell which, so neither is claimed.
 */
export function madeByText(/** @type {Pick<ProvenanceRecord, 'source'> | null | undefined} */ record) {
  return record?.source === 'direct'
    ? 'a direct save (the Files app or an app), or a command older than the runs the OS keeps'
    : 'unknown: this browser has not been told which command';
}

/** A file's writes, newest first: command, who, when. */
export function historyList(/** @type {readonly HistoryRow[]} */ rows, { doc = document } = {}) {
  const list = el(doc, 'ol', { className: 'trust-list' });
  list.setAttribute('aria-label', 'Versions of this file, newest first');
  for (const row of rows) {
    list.append(el(doc, 'li', {}, [el(doc, 'div', { className: 'trust-row' }, [
      el(doc, 'code', { textContent: row.command ?? '(a direct save)' }),
      el(doc, 'small', { textContent: `${row.user ?? 'someone'} · ${whenText(row.atMs)}${Number.isInteger(row.exitCode) && row.exitCode !== 0 ? ` · exit ${row.exitCode}` : ''}` }),
    ])]));
  }
  return list;
}

/**
 * A shared terminal's strip: the latest result's badge and command, and "Who ran what": every
 * kept result as a button that opens its provenance. `rows()` gives the terminal's journal rows,
 * `badgeOf(row, checking)` a row's badge, `open(row)` its provenance. Call `update()` when rows
 * change; it reads the badge only while the strip is shown.
 * @param {HTMLElement} host
 * @param {{ rows: () => readonly TerminalRow[], badgeOf: RowBadge, open: (row: TerminalRow) => unknown, visible?: () => unknown, doc?: Document }} options
 */
export function mountTrustStrip(host, { rows, badgeOf, open, visible = () => true, doc = document }) {
  installStyle(doc);
  const strip = el(doc, 'div', { className: 'trust-strip', hidden: true });
  strip.dataset.trustStrip = '';
  const latest = el(doc, 'div', { className: 'trust-latest' });
  const all = button('Who ran what', { variant: 'ghost', size: 'sm', doc, title: 'Every command in this terminal: who ran it, and how your browser knows its result', onClick: () => {
    const list = el(doc, 'ul', { className: 'trust-list' });
    const kept = rows();
    for (const row of [...kept].reverse()) {
      const item = el(doc, 'button', { className: 'trust-row', type: 'button' });
      item.dataset.operationId = row.operationId;
      item.append(el(doc, 'code', { textContent: row.command?.cmd ?? '' }));
      const slot = el(doc, 'span');
      item.append(slot, el(doc, 'small', { textContent: `${row.user ?? 'someone'}${row.at ? ' · ' + whenText(row.at) : ''}` }));
      void Promise.resolve(badgeOf(row)).then(b => slot.replaceChildren(trustBadgeNode(b, { doc }))).catch(() => {});
      item.addEventListener('click', () => { dialog.close('open'); open(row); });
      list.append(el(doc, 'li', {}, [item]));
    }
    const { dialog } = openDialog({ title: 'Who ran what in this terminal', body: kept.length ? [list] : [el(doc, 'p', { textContent: 'No shared commands yet.' })], doc });
    dialog.dataset.trustDialog = 'who-ran-what';
  } });
  all.dataset.action = 'trust-who';
  strip.append(latest, all);
  host.append(strip);
  /** @type {string | null} */
  let shownFor = null;
  let seq = 0;
  async function update() {
    const row = rows().at(-1);
    strip.hidden = !row;
    if (!row || !visible()) return;
    const mine = ++seq;
    const what = el(doc, 'button', { className: 'trust-what os-btn ghost sm', type: 'button', textContent: row.command?.cmd ?? '', title: 'Where this result came from' });
    what.dataset.action = 'trust-open';
    what.addEventListener('click', () => open(row));
    if (shownFor !== row.operationId) {
      // The result shows at once as signed; the evidence replaces the badge when it arrives.
      latest.replaceChildren(trustBadgeNode(trustBadge({ signer: row.user }), { doc }), what);
      shownFor = row.operationId;
    }
    const b = await Promise.resolve(badgeOf(row)).catch(() => null);
    if (b && mine === seq) latest.replaceChildren(trustBadgeNode(b, { doc }), what);
  }
  return { update, element: strip };
}

/**
 * "What my browser did": this session's counters in plain words, and each open window's steps by
 * how they are known. Read every `intervalMs` while the dialog is open, never otherwise.
 * `windows()` gives `[{ id, title, target }]`; `attestation(target)` the window's evidence.
 * @param {{ costs: () => Promise<CostSnapshot | null>, attestation: (target: NonNullable<TrustWindow['target']>) => unknown, windows?: () => readonly TrustWindow[], name?: KeyName, intervalMs?: number, onFigures?: (figures: ReturnType<typeof explainCosts>['figures'] | null) => unknown, doc?: Document }} options
 */
export function openBrowserWork({ costs, attestation, windows = () => [], name, intervalMs = 1500, onFigures = () => {}, doc = document }) {
  installStyle(doc);
  const sentence = el(doc, 'p', { className: 'trust-work-sentence' });
  sentence.setAttribute('aria-live', 'polite');
  const figures = el(doc, 'div', { className: 'trust-work-figures' });
  const perWindow = el(doc, 'ul', { className: 'trust-list' });
  perWindow.setAttribute('aria-label', 'Open windows');
  const note = el(doc, 'p', { className: 'trust-detail', textContent:
    'Your browser is lazy: it downloads only what you look at, trusts signed steps from others without running them, and runs a step itself only when you act on it or press Verify.' });
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let timer;
  let stopped = false;
  const figure = (/** @type {number | null | undefined} */ value, /** @type {string} */ label, /** @type {(value: number) => string} */ format = v => String(v)) => el(doc, 'div', {}, [el(doc, 'b', { textContent: value === null || value === undefined ? '–' : format(value) }), el(doc, 'span', { textContent: label })]);
  async function read() {
    const snapshot = await costs().catch(() => null);
    if (stopped) return;
    const { figures: f, sentence: text } = explainCosts(snapshot);
    try { onFigures(snapshot ? f : null); } catch { /* The tray's own */ }
    sentence.textContent = text;
    figures.replaceChildren(
      figure(f.downloaded, 'downloaded', formatBytes), figure(f.fetches, 'downloads'), figure(f.programs, 'programs started'),
      figure(f.ranHere, 'steps ran here'), figure(f.trusted, 'signed steps trusted'), figure(f.checked, 'steps checked'),
      figure(f.proved, 'steps proved (zk)'), figure(f.overturned, 'overturned'));
    /** @type {HTMLElement[]} */
    const items = [];
    for (const w of windows()) {
      const a = w.target ? await Promise.resolve(attestation(w.target)).catch(() => null) : null;
      items.push(el(doc, 'li', {}, [el(doc, 'div', { className: 'trust-row' }, [el(doc, 'code', { textContent: w.title }), el(doc, 'small', { textContent: w.target ? windowWork(a, { name }) : 'Runs only in this browser' })])]));
    }
    if (!stopped) perWindow.replaceChildren(...items);
  }
  const { dialog, closed } = openDialog({ title: 'What my browser did', body: [sentence, figures, note, perWindow], doc });
  dialog.dataset.trustDialog = 'browser-work';
  void read();
  timer = setInterval(() => { if (!doc.hidden) void read(); }, intervalMs);
  void closed.then(() => { stopped = true; clearInterval(timer); });
  return { dialog, closed, refresh: read };
}

/** The OS topic whose runs make the shared terminal's results and the drive's files. */
const OS_TOPIC = 'os/desktop';

/**
 * The Desktop's trust surfaces over its session and demand helper: page.mjs hooks each in with
 * one call. `session()` gives the page session (it may open later), `demand` the page's
 * `createDemand`, `windows()` the open shared windows as `[{ id, title, target }]`.
 */
const COACH_SEEN = 'chronolog-desktop.trust-coach-seen';
/**
 * The shield's coach mark. It says what the panel shows, and no more: not everything here ran in
 * this browser (signed steps from others are trusted until Verify runs them).
 */
export const COACH_TEXT = 'See what your browser ran, trusted and checked — open to see how each result is known.';

/**
 * A run's badge `b` with how the cell's output compares with the run's recorded reply: `matches`,
 * `earlier` (the run's reply, of an earlier version of the cell's source), `differs` (not what the
 * run printed: changed afterwards, or another run's), `unchecked` (a plot is not on this drive
 * yet) or `pending` (the run has no reply yet); null leaves `b` as it is.
 */
export function runOutput(/** @type {TrustBadge} */ b, /** @type {'matches' | 'earlier' | 'differs' | 'unchecked' | 'pending' | null | undefined} */ output, /** @type {string | null} */ who = null) {
  if (!output) return b;
  const theirs = who ? `${who}'s run` : 'the run';
  if (output === 'differs') {
    return Object.freeze({ ...b, state: 'differs', tone: 'danger', text: `Output differs from ${theirs}`, canVerify: false,
      detail: `${b.text}. This cell's output is not what ${theirs} printed: it was changed after the run, or the cell names another run's output.` });
  }
  const signed = b.state === 'signed' ? b.text.replace(/ · not checked$/u, '') : b.text;
  if (output === 'matches') {
    if (b.state === 'ran-here' && !who) return b;
    return Object.freeze({ ...b, text: b.state === 'signed' ? `${signed} · output matches their run` : `${b.text} · output matches`,
      detail: `${b.detail} The cell's output is what the signed run printed.` });
  }
  const suffix = { earlier: 'output of an earlier version', unchecked: 'output not compared', pending: 'run not finished' }[output];
  const why = { earlier: 'The output is what the signed run printed, for an earlier version of this cell\'s source.',
    unchecked: 'A plot in this output is not on the drive here yet, so it was not compared with the run.',
    pending: 'The run has not printed its reply yet.' }[output];
  return suffix ? Object.freeze({ ...b, text: `${signed} · ${suffix}`, detail: `${b.detail} ${why}` }) : b;
}

/**
 * @param {{ session: () => import('./page.mjs').DesktopSession | null | undefined, demand: import('@tendriller/kit/helpers/demand').Demand, windows?: () => readonly TrustWindow[], doc?: Document }} options
 */
export function createDesktopTrust({ session, demand, windows = () => [], doc = document }) {
  const me = () => session()?.publicKeyHex ?? null;
  /** @type {HTMLButtonElement | null} */
  let tray = null;
  /** @type {HTMLDivElement | null} */
  let coach = null;
  /** @type {((event: KeyboardEvent) => void) | null} */
  let coachKeys = null;
  const coachSeen = () => { try { return globalThis.localStorage?.getItem(COACH_SEEN) === '1'; } catch { return true; } };
  function closeCoach(/** @type {boolean} */ remember) {
    if (remember) { try { globalThis.localStorage?.setItem(COACH_SEEN, '1'); } catch { /* Private mode: this view only */ } }
    if (coachKeys) doc.removeEventListener('keydown', coachKeys);
    coachKeys = null;
    coach?.remove();
    coach = null;
  }
  const name = (/** @type {string} */ key) => keyName(key, { me: me() });
  /** @type {Set<string>} */
  const submitted = new Set();
  const osTarget = { topic: OS_TOPIC };
  // Every backend's costs answers with a promise
  const costs = () => /** @type {Promise<CostSnapshot>} */ (demand.costs());
  const evidence = () => /** @type {ReturnType<NonNullable<VerifyInput['evidence']>>} */ (demand.evidence());
  const backend = { costs, evidence, name, doc };
  const isFact = (/** @type {unknown} */ id) => typeof id === 'string' && /^[0-9a-f]{64}$/u.test(id);
  // A result's own fact (`resultFact`: its factId) when it names one and the session answers per fact;
  // else no evidence: it reads "Signed by …, not checked". A topic's counts are every step in the
  // topic, so they would mark a result by others' steps ("ran in your browser" for a run this
  // browser took from a checkpoint). Verify still runs the topic's checks (`targetOf`).
  // Callers pass the fact id, never the write's opId.
  const perFact = (/** @type {unknown} */ id) => isFact(id) && typeof demand.factAttestation === 'function';
  const evidenceOf = (/** @type {unknown} */ id) => (perFact(id) ? Promise.resolve().then(() => demand.factAttestation(/** @type {string} */ (id))).catch(() => null) : Promise.resolve(null));
  const targetOf = (/** @type {unknown} */ id) => (perFact(id) ? { factId: /** @type {string} */ (id) } : osTarget);
  const verifyOf = (/** @type {unknown} */ id) => () => demand.verify(targetOf(id));
  const checkProofOf = (/** @type {unknown} */ id) => (typeof demand.checkProof === 'function' ? () => /** @type {ReturnType<CheckProof>} */ (demand.checkProof(targetOf(id))) : null);

  /** What one run read (`{ reads, readsOver }`), from the OS's kept result for its write (`opId`); null when no longer kept. */
  const runReadsOf = async (/** @type {unknown} */ opId) => {
    const found = /** @type {{ result?: Partial<RunReads> | null } | null | undefined} */ (await session()?.query(OS_TOPIC, { query: 'result', opId }));
    return found?.result ? { reads: found.result.reads ?? null, readsOver: found.result.readsOver ?? null } : null;
  };

  /** A terminal row's badge: signed by its user, from its own fact's evidence; this tab's own runs ran here. */
  const rowBadge = async (/** @type {TerminalRow} */ row, checking = false) => trustBadge({
    signer: row.user ?? null, signerKey: row.by ?? null, mine: submitted.has(row.operationId), checking,
    attestation: await evidenceOf(resultFact(row)),
  }, { name });

  function openRow(/** @type {TerminalRow} */ row, /** @type {string | null} */ windowId = null) {
    const record = { command: row.command?.cmd ?? null, cwd: row.command?.cwd ?? null, user: row.user ?? null, atMs: row.at ?? null,
      exitCode: row.result?.exitCode ?? null, opId: row.opId ?? null, factId: resultFact(row), source: 'command' };
    const mine = submitted.has(row.operationId);
    return openProvenance({ title: 'Where this result came from', record, badgeOf: (/** @type {boolean | undefined} */ checking) => rowBadge(row, checking),
      verify: mine ? null : verifyOf(record.factId), checkProof: mine ? null : checkProofOf(record.factId), window: windowId,
      reads: isFact(row.opId) && session() ? () => runReadsOf(row.opId) : null, ...backend });
  }

  return {
    name,
    /**
     * A run's badge (a Notebook cell's): who signed it (`signerKey`, the run fact's author, or a
     * `signer` name), whether this tab ran it (`mine`), its own fact's evidence when it names one
     * (`factId`), and how the cell's output compares with the run's reply (`output`, `runOutput`).
     * Never another run's: a topic's counts are not.
     */
    runBadge: async (/** @type {{ signer?: string | null, signerKey?: string | null, mine?: boolean, factId?: unknown, output?: Parameters<typeof runOutput>[1] }} */ { signer = null, signerKey = null, mine = false, factId = null, output = null } = {}) => {
      const who = signer ?? (signerKey ? name(signerKey) : null);
      return runOutput(trustBadge({ signer: who, signerKey, mine, attestation: await evidenceOf(factId) }, { name }), output, who);
    },
    /** This tab submitted `operationId` (its device ran it). */
    submitted: (/** @type {string} */ operationId) => { submitted.add(operationId); },
    /** The strip under a shared terminal; `rows()` its journal rows. Returns `{ update }`. */
    shellStrip(/** @type {HTMLElement} */ host, /** @type {{ rows: () => readonly TerminalRow[], windowId?: string | null, visible?: () => unknown }} */ { rows, windowId, visible }) {
      return mountTrustStrip(host, { rows, visible, doc, badgeOf: row => rowBadge(row), open: row => openRow(row, windowId) });
    },
    /** "Where from?" for a drive path: read on click only (the provenance module loads then too). */
    async openFile(/** @type {string} */ path) {
      const s = session();
      if (!s) return null;
      const { pathProvenance, fileHistory } = await import('@chronolog/wasm-os/provenance');
      const query = (/** @type {string} */ topic, /** @type {unknown} */ input) => s.query(topic, input);
      const record = await pathProvenance(query, path, { os: OS_TOPIC }).catch(() => null);
      if (!record) {
        const { dialog } = openDialog({ title: 'Where this file came from', body: [el(doc, 'p', { textContent: 'This file is not in the shared drive, or it has not reached this browser yet.' })], doc });
        return dialog;
      }
      const mine = record.author !== null && record.author === me();
      const byCommand = record.source === 'command';
      const badgeOf = async (/** @type {boolean | undefined} */ checking) => trustBadge({ signer: record.user ?? (record.author ? name(record.author) : null), signerKey: record.author, mine, checking,
        // A direct save is a signed write every replica folds (its fact has no step: "Signed by");
        // a command's run reads its own fact's evidence
        attestation: await evidenceOf(resultFact(record)) }, { name });
      return openProvenance({ title: 'Where this file came from', record, badgeOf, verify: byCommand && !mine ? verifyOf(resultFact(record)) : null,
        checkProof: byCommand && !mine ? checkProofOf(resultFact(record)) : null,
        history: () => /** @type {Promise<HistoryRow[]>} unreadable runs are filtered out */ (fileHistory(query, path, { os: OS_TOPIC })),
        // provenance.mjs types the reads as strings; the OS keeps what it found at each path (os-topic.mjs)
        reads: byCommand ? async () => ({ reads: /** @type {RunReads['reads']} */ (/** @type {unknown} */ (record.reads ?? null)), readsOver: record.readsOver ?? null }) : null, ...backend });
    },
    /**
     * A compile this browser made, against the build claimed for the same inputs (build-note.mjs
     * `compileNote({ claims, onBuild })`: `{ sha256, claimed, path, claimers? }`): "Your build of
     * hello matches Ada's bit for bit (SHA-256 …)", or the difference. Returns the `buildMatch`.
     */
    onBuild(/** @type {Parameters<typeof buildMatch>[0]} */ build) {
      const match = buildMatch(build, { name });
      if (!match || match.state === 'alone') return match;
      toast(match.text, { tone: match.state === 'matches' ? 'ok' : 'danger', duration: 8000, doc });
      return match;
    },
    /**
     * The status bar's trust shield: opens "What my browser did". Named "Verified locally"; neutral
     * while every check passes, amber (`data-trust="warn"`) when this browser cannot count its
     * checks, red (`"danger"`) when a signed step turned out wrong. It reads the counts only when
     * someone points at it or opens it, never on a timer.
     */
    trayButton() {
      if (tray) return tray;
      const show = (/** @type {ReturnType<typeof explainCosts>['figures'] | null} */ figures) => {
        // Runs only once the tray button exists
        const shield = /** @type {HTMLButtonElement} */ (tray);
        const state = figures === null ? 'warn' : figures?.overturned ? 'danger' : '';
        if ((shield.dataset.trust ?? '') === state) return;
        if (state) shield.dataset.trust = state; else delete shield.dataset.trust;
        shield.title = state === 'danger' ? `Verified locally · ${figures?.overturned} signed step${figures?.overturned === 1 ? '' : 's'} turned out wrong when checked`
          : state === 'warn' ? 'Verified locally · this browser cannot count its checks yet'
            : 'Verified locally: what this browser downloaded, ran, trusted and checked';
      };
      const peek = () => { void Promise.resolve().then(costs).then(c => show(c ? explainCosts(c).figures : null)).catch(() => show(null)); };
      tray = button('', { variant: 'ghost', size: 'sm', doc, label: 'Verified locally',
        title: 'Verified locally: what this browser downloaded, ran, trusted and checked', onClick: () => { closeCoach(true); openBrowserWork({
          costs, attestation: (/** @type {NonNullable<TrustWindow['target']>} */ target) => demand.attestation(target), windows, name, onFigures: show, doc }); } });
      tray.id = 'sb-browser-work';
      tray.addEventListener('pointerenter', peek);
      tray.addEventListener('focus', peek);
      const ns = 'http://www.w3.org/2000/svg';
      const icon = doc.createElementNS(ns, 'svg');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.setAttribute('aria-hidden', 'true');
      const path = doc.createElementNS(ns, 'path');
      path.setAttribute('d', 'M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3zm-2.5 9.2 1.8 1.8 3.6-3.8');
      icon.append(path);
      tray.append(icon);
      return tray;
    },
    /**
     * Once per browser: a coach mark under the shield (`COACH_TEXT`). Dismissed by Got it, Escape, or opening the shield; remembered in localStorage.
     */
    coachTray() {
      // Automated browsers (navigator.webdriver) get no onboarding overlay over the windows they drive
      if (!tray?.isConnected || coach || coachSeen() || globalThis.navigator?.webdriver) return null;
      const shield = tray;
      const rect = shield.getBoundingClientRect();
      if (!rect.width) return null;
      coach = el(doc, 'div', { className: 'sb-coach' });
      coach.setAttribute('role', 'dialog');
      coach.setAttribute('aria-label', 'Verified locally');
      const text = el(doc, 'p', { textContent: COACH_TEXT });
      const actions = el(doc, 'div', { className: 'sb-coach-actions' }, [
        button('Show me', { variant: 'ghost', size: 'sm', doc, onClick: () => tray?.click() }),
        button('Got it', { size: 'sm', doc, onClick: () => closeCoach(true) }),
      ]);
      coach.append(text, actions);
      // Under the shield, kept 8 px inside a narrow view; the arrow points at the shield's middle
      const view = doc.documentElement.clientWidth, width = Math.min(280, view - 16);
      const right = Math.max(8, Math.min(view - rect.right - 8, view - width - 8));
      const toMiddle = view - (rect.left + rect.width / 2) - right - 5;
      coach.style.right = right + 'px';
      coach.style.setProperty('--coach-arrow', Math.max(10, Math.min(width - 20, toMiddle)) + 'px');
      // Escape dismisses it wherever focus is (it never takes focus itself); from inside, focus goes to the shield
      // (bubbling, and passed on: a terminal or app that handles Escape itself keeps it)
      coachKeys = event => {
        if (event.key !== 'Escape' || !coach) return;
        const inside = coach.contains(doc.activeElement);
        if (inside) event.stopPropagation();
        closeCoach(true);
        if (inside) shield.focus();
      };
      doc.addEventListener('keydown', coachKeys);
      (doc.getElementById('computer-chassis') ?? doc.body).append(coach);
      // Any click elsewhere puts it away for this visit; only Got it or the shield remember it
      const away = (/** @type {Event} */ event) => { if (!coach?.contains(/** @type {Node | null} */ (event.target))) closeCoach(false); };
      doc.addEventListener('pointerdown', away, { capture: true, once: true });
      return coach;
    },
  };
}
