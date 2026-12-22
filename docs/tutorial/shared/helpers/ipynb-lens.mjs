// Jupyter notebooks as a format lens. Each cell is its own unit of change:
// keyed by its nbformat 4.5 id and placed by a fractional order key, so
// concurrent adds, deletes, moves, edits and runs of different cells always
// merge. Two edits to one cell's source merge line by line, then character by
// character; only an edit of the same place on both sides keeps both versions,
// the other one as a new cell beside it marked `conflict: {of: id}`.
// A run changes a cell's outputs, execution count and `run` record; the record
// names the source it ran (`run.of`, a textStamp), so a run whose source changed
// meanwhile is kept and reads as stale. Concurrent runs of one cell keep the one
// of the merged source, then the later one. The document's `kernel` record names
// the kernel process state the outputs came from (notebook-kernel.mjs in
// Chronolog OS); concurrent runs keep the one with the later step. Exported
// .ipynb files keep the kernel under metadata.chronolog and each cell's order,
// run and conflict mark under its metadata.chronolog.
import { canonical, canonicalText, defineLens, describeChange, keyedDelta, orderKeyBetween, textStamp, validOrderKey } from './format-lens.mjs';

/** @typedef {import('./format-lens.mjs').Item} Item */

export const KERNELSPEC = Object.freeze({ name: 'python3', display_name: 'Python 3 (Chronolog OS)', language: 'python' });
const LANGUAGE = Object.freeze({ name: 'python', file_extension: '.py', mimetype: 'text/x-python' });
const cellTypes = new Set(['code', 'markdown', 'raw']);
const cellId = /^[a-zA-Z0-9-_]{1,64}$/u;
/** @returns {value is Record<string, unknown>} */
const record = (/** @type {unknown} */ value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// nbformat stores multiline strings either whole or as a list of lines.
const multiline = (/** @type {unknown} */ value) => Array.isArray(value) ? value.map(String).join('') : typeof value === 'string' ? value : '';

/** A cell as a file, an app or a lens document holds it; `normalizeCells` checks every field. */
/**
 * @typedef {object} NotebookCell
 * @property {string} [id]
 * @property {string} [cell_type]
 * @property {unknown} [source]
 * @property {Record<string, unknown>} [metadata]
 * @property {string} [order]
 * @property {Record<string, unknown>} [run]
 * @property {{ of?: unknown }} [conflict]
 * @property {unknown[]} [outputs]
 * @property {number | null} [execution_count]
 * @property {Record<string, unknown>} [attachments]
 */
/** A notebook an app serialized, or nbformat as parsed. @typedef {{ type?: string, nbformat?: number, cells?: unknown, metadata?: Record<string, unknown>, kernel?: unknown }} NotebookScene */
/** The canonical lens document. @typedef {{ type: 'ipynb', cells: (NotebookCell & { id: string, order: string })[], metadata: Record<string, unknown>, kernel?: KernelRecord | null }} NotebookDocument */
/** The kernel process the outputs came from. @typedef {{ pid?: string, window?: string, incarnation?: number, step?: number, checkpointRoot?: string, count?: number, implementation?: string, python?: string, forkedFrom?: unknown }} KernelRecord */
/** A normalized nbformat output. @typedef {{ output_type: string } & Record<string, unknown>} NotebookOutput */

/** @returns {NotebookOutput | null} */
function normalizeOutput(/** @type {unknown} */ output) {
  if (!record(output)) return null;
  const type = output.output_type;
  if (type === 'stream') return { output_type: type, name: output.name === 'stderr' ? 'stderr' : 'stdout', text: multiline(output.text) };
  if (type === 'error') return { output_type: type, ename: String(output.ename ?? ''), evalue: String(output.evalue ?? ''),
    traceback: Array.isArray(output.traceback) ? output.traceback.map(String) : [] };
  if (type !== 'display_data' && type !== 'execute_result') return null;
  const data = /** @type {Record<string, unknown>} */ ({});
  for (const [mime, value] of Object.entries(record(output.data) ? output.data : {}))
    data[mime] = mime === 'application/json' || /\+json$/u.test(mime) ? value : multiline(value);
  return { output_type: type, data, metadata: record(output.metadata) ? output.metadata : {},
    ...(type === 'execute_result' && { execution_count: Number.isSafeInteger(output.execution_count) ? output.execution_count : null }) };
}

// A cell without a valid id (nbformat < 4.5) gets one from its position and
// source, so the same file always reads the same way.
function fallbackId(/** @type {NotebookCell} */ cell, /** @type {number} */ index, /** @type {ReadonlySet<string>} */ taken) {
  let hash = 0x811c9dc5;
  for (const char of index + ':' + multiline(cell?.source)) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  let id = 'cell-' + (hash >>> 0).toString(36);
  while (taken.has(id)) id += 'x';
  return id;
}

/** The stamp a run records as `run.of`: which source it executed. */
export const sourceStamp = (/** @type {unknown} */ source) => textStamp(String(source ?? ''));

// `n` order keys between two keys (null: open end), short ones first.
/**
 * @param {string | null} low
 * @param {string | null} high
 * @param {number} n
 * @returns {string[]}
 */
function keysBetween(low, high, n) {
  if (n <= 0) return [];
  if (high === null) {
    const keys = /** @type {string[]} */ ([]);
    for (let i = 0; i < n; i++) keys.push(low = orderKeyBetween(low, null));
    return keys;
  }
  const half = (n - 1) >> 1, middle = orderKeyBetween(low, high);
  return [...keysBetween(low, middle, half), middle, ...keysBetween(middle, high, n - 1 - half)];
}

// The longest run of cells whose order keys already rise in page order keeps
// its keys; every other cell (new, moved, or with a repeated key) gets a fresh
// key between its neighbours. The editor only reorders the list.
/** @template {{ order?: unknown }} Cell @param {Cell[]} cells */
function placeCells(cells) {
  const keys = cells.map(cell => validOrderKey(cell.order) ? /** @type {string} */ (cell.order) : null);
  const tails = /** @type {number[]} */ ([]), previous = /** @type {number[]} */ (new Array(cells.length).fill(-1));
  keys.forEach((key, i) => {
    if (key === null) return;
    let low = 0, high = tails.length;
    while (low < high) { const mid = (low + high) >> 1; if (/** @type {string} only keyed cells are kept */ (keys[tails[mid]]) < key) low = mid + 1; else high = mid; }
    previous[i] = low ? tails[low - 1] : -1;
    tails[low] = i;
  });
  const keep = /** @type {Set<number>} */ (new Set());
  for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i]) keep.add(i);
  const out = /** @type {(Cell & { order?: unknown })[]} */ ([]);
  for (let i = 0; i < cells.length;) {
    if (keep.has(i)) { out.push(cells[i]); i++; continue; }
    let j = i;
    while (j < cells.length && !keep.has(j)) j++;
    const fresh = keysBetween(/** @type {string | undefined} a kept or a fresh key */ (out.at(-1)?.order) ?? null, j < cells.length ? keys[j] : null, j - i);
    for (let k = i; k < j; k++) out.push({ ...cells[k], order: fresh[k - i] });
    i = j;
  }
  return out;
}

// A cell's order, run and conflict mark: top-level in the document, under
// metadata.chronolog in an .ipynb file.
function normalizeCells(/** @type {unknown} */ cells) {
  const taken = /** @type {Set<string>} */ (new Set());
  return placeCells(/** @type {NotebookCell[]} each field is checked below */ ((Array.isArray(cells) ? cells : []).filter(record)).map((cell, index) => {
    const type = cellTypes.has(/** @type {string} */ (cell.cell_type)) ? /** @type {string} */ (cell.cell_type) : 'raw';
    const id = typeof cell.id === 'string' && cellId.test(cell.id) && !taken.has(cell.id) ? cell.id : fallbackId(cell, index, taken);
    taken.add(id);
    const { chronolog, ...metadata } = record(cell.metadata) ? cell.metadata : {};
    const { order, run, conflict, ...rest } = record(chronolog) ? chronolog : {};
    if (Object.keys(rest).length) metadata.chronolog = rest;
    const out = /** @type {NotebookCell & { id: string }} */ ({ id, cell_type: type, source: multiline(cell.source), metadata, order: /** @type {string | undefined} */ (cell.order ?? order) });
    const mark = cell.conflict ?? conflict;
    if (record(mark) && typeof mark.of === 'string' && cellId.test(mark.of)) out.conflict = { of: mark.of };
    if (type === 'code') {
      out.outputs = (Array.isArray(cell.outputs) ? cell.outputs : []).map(normalizeOutput).filter(Boolean);
      out.execution_count = Number.isSafeInteger(cell.execution_count) ? cell.execution_count : null;
      const ran = cell.run ?? run;
      if (record(ran)) out.run = ran;
    } else if (record(cell.attachments)) out.attachments = cell.attachments;
    return out;
  }));
}

/** @returns {KernelRecord | null} */
function kernelRecord(/** @type {unknown} */ value) {
  if (!record(value) || typeof value.pid !== 'string') return null;
  const keep = ['pid', 'window', 'incarnation', 'step', 'checkpointRoot', 'count', 'implementation', 'python', 'forkedFrom'];
  return Object.fromEntries(keep.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
}

export const ipynbLens = /** @type {typeof defineLens<NotebookScene>} */ (defineLens)({
  type: 'ipynb',
  version: 2,
  title: 'Notebook',
  scope: 'Jupyter notebook',
  collections: {
    cells: {
      key: 'id', order: 'order', text: ['source'], keep: 'conflict',
      derived: { from: 'source', fields: ['execution_count', 'outputs', 'run'], stamp: 'run.of', latest: 'run.at' },
    },
  },
  fields: { kernel: { latest: 'step' }, metadata: 'keys' },
  persist(notebook) {
    const { chronolog, ...metadata } = record(notebook?.metadata) ? notebook.metadata : {};
    return {
      cells: normalizeCells(notebook?.cells),
      metadata: { kernelspec: { ...KERNELSPEC }, language_info: { ...LANGUAGE }, ...metadata },
      nbformat: 4,
      nbformat_minor: 5,
      kernel: kernelRecord(notebook?.kernel ?? /** @type {{ kernel?: unknown } | undefined} */ (chronolog)?.kernel),
    };
  },
});

/**
 * A notebook (nbformat JSON text or object, or a lens document) as a canonical lens document.
 * @param {unknown} input
 * @returns {NotebookDocument}
 */
export function fromIpynb(input) {
  const notebook = typeof input === 'string' ? JSON.parse(input) : input;
  if (!record(notebook) || (notebook.type !== ipynbLens.type && notebook.nbformat !== 4))
    throw Error('This is not an nbformat 4 notebook.');
  return /** @type {NotebookDocument} */ (/** @type {unknown} */ (ipynbLens.document(notebook)));
}

/**
 * The document as an nbformat 4.5 notebook, with stable key order.
 * @param {unknown} doc
 */
export function toIpynb(doc) {
  const { cells, metadata, kernel } = /** @type {NotebookDocument} */ (/** @type {unknown} */ (ipynbLens.parse(doc)));
  return canonical({
    cells: cells.map(({ order, run, conflict, ...cell }) => ({ ...cell,
      metadata: { ...cell.metadata, chronolog: { .../** @type {Record<string, unknown> | undefined} */ (cell.metadata?.chronolog), order, run, conflict } } })),
    nbformat: 4, nbformat_minor: 5,
    metadata: { ...metadata, ...(kernel && { chronolog: { kernel } }) },
  });
}
export const ipynbText = (/** @type {unknown} */ doc) => JSON.stringify(toIpynb(doc), null, 1) + '\n';

const runFields = new Set(['outputs', 'execution_count', 'run']);
function cells(/** @type {Iterable<number>} */ numbers) {
  const sorted = [...numbers].sort((a, b) => a - b);
  if (sorted.length === 1) return 'cell ' + sorted[0];
  if (sorted.length === 2) return 'cells ' + sorted[0] + ' and ' + sorted[1];
  return sorted.length + ' cells';
}

/**
 * The History label for one save: "Ran cell 3", "Edited cell 2",
 * "Added cell 4", "Deleted cell 2", "Moved cell 3", combined with commas.
 * Cells are numbered by their position, as Jupyter shows them.
 *
 * @param {NotebookDocument | null | undefined} before
 * @param {NotebookDocument} after
 * @returns {string}
 */
export function describeNotebookChange(before, after) {
  if (!before) return 'Opened notebook';
  const { collections: { cells: delta }, fields } = keyedDelta(ipynbLens.keyed, /** @type {Item} */ (/** @type {unknown} */ (before)), /** @type {Item} */ (/** @type {unknown} */ (after)));
  const position = (/** @type {NotebookDocument} */ doc, /** @type {unknown} */ id) => doc.cells.findIndex(cell => cell.id === id) + 1;
  const groups = /** @type {Map<string, number[]>} */ (new Map());
  const note = (/** @type {string} */ verb, /** @type {number} */ number) => {
    const numbers = groups.get(verb);
    if (numbers) numbers.push(number); else groups.set(verb, [number]);
  };
  for (const id of delta.added) note('Added', position(after, id));
  for (const id of delta.removed) note('Deleted', position(before, id));
  const edited = new Set();
  for (const [id, names] of delta.changed) {
    // A new order key alone is a move, named below.
    const changed = new Set([...names].filter(field => field !== 'order'));
    if (!changed.size) continue;
    edited.add(id);
    const number = position(after, id);
    const ran = [...changed].some(field => runFields.has(field));
    if (changed.has('cell_type')) note('Changed the type of', number);
    else if (changed.has('source') && ran) note('Edited and ran', number);
    else if (ran) note(after.cells[number - 1].outputs?.length || after.cells[number - 1].execution_count !== null ? 'Ran' : 'Cleared', number);
    else note('Edited', number);
  }
  const kept = new Set(before.cells.map(cell => cell.id).filter(id => after.cells.some(cell => cell.id === id)));
  const order = (/** @type {NotebookDocument} */ doc) => doc.cells.map(cell => cell.id).filter(id => kept.has(id));
  const was = order(before), now = order(after);
  if (was.join() !== now.join()) {
    // The cells whose neighbours changed least: the ones that were dragged.
    const moved = now.filter((id, i) => was.indexOf(id) !== i && !edited.has(id));
    const longest = moved.filter(id => Math.abs(was.indexOf(id) - now.indexOf(id)) === Math.max(...moved.map(m => Math.abs(was.indexOf(m) - now.indexOf(m)))));
    for (const id of longest.slice(0, 1)) note('Moved', position(after, id));
  }
  const rank = (/** @type {string} */ verb) => ['Ran', 'Edited and ran', 'Edited', 'Added', 'Deleted', 'Moved', 'Cleared'].indexOf(verb) + 1 || 9;
  const clauses = [...groups].sort(([a], [b]) => rank(a) - rank(b))
    .map(([verb, numbers]) => verb + ' ' + cells(numbers));
  if (fields.has('kernel') && !groups.has('Ran') && !groups.has('Edited and ran')) {
    const kernel = after.kernel;
    clauses.push(!kernel ? 'Ended the kernel' : kernel.forkedFrom && kernel.pid !== before.kernel?.pid ? 'Forked the kernel' : 'Started the kernel');
  }
  if (fields.has('metadata')) clauses.push('Changed notebook settings');
  if (!clauses.length) return describeChange(ipynbLens, /** @type {Item} */ (/** @type {unknown} */ (before)), /** @type {Item} */ (/** @type {unknown} */ (after)));
  const text = clauses.slice(0, 3).map((clause, i) => i ? clause[0].toLowerCase() + clause.slice(1) : clause).join(', ');
  return clauses.length > 3 ? text + ', …' : text;
}

/**
 * The notebook app's side of `connectNotebook`.
 * @typedef {object} NotebookApp
 * @property {(doc: NotebookDocument) => unknown} load
 * @property {() => NotebookScene} serialize
 * @property {(onChange: (fingerprint?: unknown) => void) => unknown} subscribe
 * @property {() => unknown} [preview] a canvas, or null
 * @property {(cell: unknown) => boolean} [reveal]
 * @property {(viewers: unknown) => unknown} [presence]
 * @property {(status: unknown) => unknown} [kernelStatus]
 */
/** The Desktop's bridge, with what only notebooks ask of it. @typedef {{ changed(): unknown, register(adapter: object): unknown, kernel?: (request: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>, link?: (cell: unknown) => unknown }} NotebookBridge */

/**
 * App side: join the Desktop bridge. `app` is
 *   { load(doc), serialize() -> notebook, subscribe(onChange(fingerprint?)), preview?() -> canvas | null, reveal?(cell) -> boolean }
 * Returns { kernel(request, { signal }), describe(), current() }. `kernel`
 * sends one run to the window's kernel process through the Desktop; aborting
 * `signal` abandons a run that is not yet signed.
 *
 * @param {NotebookApp} app
 * @param {NotebookBridge | null | undefined} [bridge]
 */
export function connectNotebook(app, bridge = /** @type {{ chronologDesktop?: NotebookBridge }} */ (/** @type {unknown} */ (globalThis)).chronologDesktop) {
  if (!bridge) return null;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let last = /** @type {NotebookDocument | null} */ (null), label = '', seen = /** @type {unknown} */ (undefined), settling = false;
  const read = () => fromIpynb(JSON.parse(JSON.stringify(app.serialize())));
  app.subscribe(fingerprint => {
    const mark = fingerprint ?? canonicalText(read());
    if (mark === seen) return;
    seen = mark;
    // The app's echo of a restore is not an edit.
    if (settling && last && canonicalText(read()) === canonicalText(last)) return;
    settling = false;
    bridge.changed();
  });
  bridge.register({
    mode: 'project',
    label: () => label || 'Notebook',
    describe: () => ({ summary: label, scope: ipynbLens.scope }),
    observe: () => canonicalText(read()),
    // The small picture signed into each save for others' summaries, when the app draws one.
    ...(typeof app.preview === 'function' && { preview: () => app.preview?.() }),
    // A link to a cell opened (c=): the app scrolls to it and marks it; true when it has the cell.
    ...(typeof app.reveal === 'function' && { reveal: (/** @type {unknown} */ cell) => app.reveal?.(cell) }),
    // Active viewers in the same notebook window (Desktop presence).
    ...(typeof app.presence === 'function' && { presence: (/** @type {unknown} */ viewers) => app.presence?.(viewers) }),
    // Push updates for shared kernel live status (replaces polling).
    ...(typeof app.kernelStatus === 'function' && { kernelStatus: (/** @type {unknown} */ status) => app.kernelStatus?.(status) }),
    save() {
      const doc = read();
      label = describeNotebookChange(last, doc);
      last = doc;
      return encoder.encode(canonicalText(doc));
    },
    async restore(/** @type {Uint8Array} */ bytes) {
      const doc = ipynbLens.parse(decoder.decode(bytes));
      settling = true;
      const restored = /** @type {NotebookDocument} */ (/** @type {unknown} */ (ipynbLens.document(doc)));
      last = restored;
      label = '';
      await app.load(JSON.parse(JSON.stringify(restored)));
    },
  });
  return {
    /** @param {unknown} request @param {{ signal?: AbortSignal }} [options] */
    kernel: (request, options) => typeof bridge.kernel === 'function'
      ? bridge.kernel(request, options) : Promise.reject(Error('This window has no kernel.')),
    describe: () => label,
    current: read,
    // Ask the Desktop to copy a link to a cell (its id or 0-based index); absent outside a Desktop that offers links.
    ...(typeof bridge.link === 'function' && { link: (/** @type {unknown} */ cell) => bridge.link?.(cell) }),
  };
}
