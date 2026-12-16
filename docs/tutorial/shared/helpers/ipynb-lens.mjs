// Jupyter notebooks as a format lens. Cells are keyed by their nbformat 4.5
// id, so concurrent edits to different cells merge and two edits to one cell's
// source go to review or a fork. A run changes a cell's outputs and execution
// count; the document's `kernel` record names the kernel process state those
// outputs came from (notebook-kernel.mjs in Chronolog OS). Exported .ipynb
// files keep that record under metadata.chronolog.
import { canonical, canonicalText, defineLens, describeChange, keyedDelta } from './format-lens.mjs';

export const KERNELSPEC = Object.freeze({ name: 'python3', display_name: 'Python 3 (Chronolog OS)', language: 'python' });
const LANGUAGE = Object.freeze({ name: 'python', file_extension: '.py', mimetype: 'text/x-python' });
const cellTypes = new Set(['code', 'markdown', 'raw']);
const cellId = /^[a-zA-Z0-9-_]{1,64}$/u;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// nbformat stores multiline strings either whole or as a list of lines.
const multiline = value => Array.isArray(value) ? value.map(String).join('') : typeof value === 'string' ? value : '';

function normalizeOutput(output) {
  if (!record(output)) return null;
  const type = output.output_type;
  if (type === 'stream') return { output_type: type, name: output.name === 'stderr' ? 'stderr' : 'stdout', text: multiline(output.text) };
  if (type === 'error') return { output_type: type, ename: String(output.ename ?? ''), evalue: String(output.evalue ?? ''),
    traceback: Array.isArray(output.traceback) ? output.traceback.map(String) : [] };
  if (type !== 'display_data' && type !== 'execute_result') return null;
  const data = {};
  for (const [mime, value] of Object.entries(record(output.data) ? output.data : {}))
    data[mime] = mime === 'application/json' || /\+json$/u.test(mime) ? value : multiline(value);
  return { output_type: type, data, metadata: record(output.metadata) ? output.metadata : {},
    ...(type === 'execute_result' && { execution_count: Number.isSafeInteger(output.execution_count) ? output.execution_count : null }) };
}

// A cell without a valid id (nbformat < 4.5) gets one from its position and
// source, so the same file always reads the same way.
function fallbackId(cell, index, taken) {
  let hash = 0x811c9dc5;
  for (const char of index + ':' + multiline(cell?.source)) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  let id = 'cell-' + (hash >>> 0).toString(36);
  while (taken.has(id)) id += 'x';
  return id;
}

function normalizeCells(cells) {
  const taken = new Set();
  return (Array.isArray(cells) ? cells : []).filter(record).map((cell, index) => {
    const type = cellTypes.has(cell.cell_type) ? cell.cell_type : 'raw';
    const id = typeof cell.id === 'string' && cellId.test(cell.id) && !taken.has(cell.id) ? cell.id : fallbackId(cell, index, taken);
    taken.add(id);
    const out = { id, cell_type: type, source: multiline(cell.source), metadata: record(cell.metadata) ? cell.metadata : {} };
    if (type === 'code') {
      out.outputs = (Array.isArray(cell.outputs) ? cell.outputs : []).map(normalizeOutput).filter(Boolean);
      out.execution_count = Number.isSafeInteger(cell.execution_count) ? cell.execution_count : null;
    } else if (record(cell.attachments)) out.attachments = cell.attachments;
    return out;
  });
}

function kernelRecord(value) {
  if (!record(value) || typeof value.pid !== 'string') return null;
  const keep = ['pid', 'window', 'incarnation', 'step', 'checkpointRoot', 'count', 'implementation', 'python', 'forkedFrom'];
  return Object.fromEntries(keep.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
}

export const ipynbLens = defineLens({
  type: 'ipynb',
  version: 1,
  title: 'Notebook',
  scope: 'Jupyter notebook',
  collections: { cells: { key: 'id' } },
  persist(notebook) {
    const { chronolog, ...metadata } = record(notebook?.metadata) ? notebook.metadata : {};
    return {
      cells: normalizeCells(notebook?.cells),
      metadata: { kernelspec: { ...KERNELSPEC }, language_info: { ...LANGUAGE }, ...metadata },
      nbformat: 4,
      nbformat_minor: 5,
      kernel: kernelRecord(notebook?.kernel ?? chronolog?.kernel),
    };
  },
});

/** A notebook (nbformat JSON text or object, or a lens document) as a canonical lens document. */
export function fromIpynb(input) {
  const notebook = typeof input === 'string' ? JSON.parse(input) : input;
  if (!record(notebook) || (notebook.type !== ipynbLens.type && notebook.nbformat !== 4))
    throw Error('This is not an nbformat 4 notebook.');
  return ipynbLens.document(notebook);
}

/** The document as an nbformat 4.5 notebook, with stable key order. */
export function toIpynb(doc) {
  const { cells, metadata, kernel } = ipynbLens.parse(doc);
  return canonical({
    cells, nbformat: 4, nbformat_minor: 5,
    metadata: { ...metadata, ...(kernel && { chronolog: { kernel } }) },
  });
}
export const ipynbText = doc => JSON.stringify(toIpynb(doc), null, 1) + '\n';

const runFields = new Set(['outputs', 'execution_count']);
function cells(numbers) {
  const sorted = [...numbers].sort((a, b) => a - b);
  if (sorted.length === 1) return 'cell ' + sorted[0];
  if (sorted.length === 2) return 'cells ' + sorted[0] + ' and ' + sorted[1];
  return sorted.length + ' cells';
}

/**
 * The History label for one save: "Ran cell 3", "Edited cell 2",
 * "Added cell 4", "Deleted cell 2", "Moved cell 3", combined with commas.
 * Cells are numbered by their position, as Jupyter shows them.
 */
export function describeNotebookChange(before, after) {
  if (!before) return 'Opened notebook';
  const { collections: { cells: delta }, fields } = keyedDelta(ipynbLens.keyed, before, after);
  const position = (doc, id) => doc.cells.findIndex(cell => cell.id === id) + 1;
  const groups = new Map();
  const note = (verb, number) => { if (!groups.has(verb)) groups.set(verb, []); groups.get(verb).push(number); };
  for (const id of delta.added) note('Added', position(after, id));
  for (const id of delta.removed) note('Deleted', position(before, id));
  for (const [id, changed] of delta.changed) {
    const number = position(after, id);
    const ran = [...changed].some(field => runFields.has(field));
    if (changed.has('cell_type')) note('Changed the type of', number);
    else if (changed.has('source') && ran) note('Edited and ran', number);
    else if (ran) note(after.cells[number - 1].outputs?.length || after.cells[number - 1].execution_count !== null ? 'Ran' : 'Cleared', number);
    else note('Edited', number);
  }
  const kept = new Set(before.cells.map(cell => cell.id).filter(id => after.cells.some(cell => cell.id === id)));
  const order = doc => doc.cells.map(cell => cell.id).filter(id => kept.has(id));
  const was = order(before), now = order(after);
  if (was.join() !== now.join()) {
    // The cells whose neighbours changed least: the ones that were dragged.
    const moved = now.filter((id, i) => was.indexOf(id) !== i && !delta.changed.has(id));
    const longest = moved.filter(id => Math.abs(was.indexOf(id) - now.indexOf(id)) === Math.max(...moved.map(m => Math.abs(was.indexOf(m) - now.indexOf(m)))));
    for (const id of longest.slice(0, 1)) note('Moved', position(after, id));
  }
  const rank = verb => ['Ran', 'Edited and ran', 'Edited', 'Added', 'Deleted', 'Moved', 'Cleared'].indexOf(verb) + 1 || 9;
  const clauses = [...groups].sort(([a], [b]) => rank(a) - rank(b))
    .map(([verb, numbers]) => verb + ' ' + cells(numbers));
  if (fields.has('kernel') && !groups.has('Ran') && !groups.has('Edited and ran')) {
    const kernel = after.kernel;
    clauses.push(!kernel ? 'Ended the kernel' : kernel.forkedFrom && kernel.pid !== before.kernel?.pid ? 'Forked the kernel' : 'Started the kernel');
  }
  if (fields.has('metadata')) clauses.push('Changed notebook settings');
  if (!clauses.length) return describeChange(ipynbLens, before, after);
  const text = clauses.slice(0, 3).map((clause, i) => i ? clause[0].toLowerCase() + clause.slice(1) : clause).join(', ');
  return clauses.length > 3 ? text + ', …' : text;
}

/**
 * App side: join the Desktop bridge. `app` is
 *   { load(doc), serialize() -> notebook, subscribe(onChange(fingerprint?)), preview?() -> canvas | null, reveal?(cell) -> boolean }
 * Returns { kernel(request, { signal }), describe(), current() }. `kernel`
 * sends one run to the window's kernel process through the Desktop; aborting
 * `signal` abandons a run that is not yet signed.
 */
export function connectNotebook(app, bridge = globalThis.chronologDesktop) {
  if (!bridge) return null;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let last = null, label = '', seen, settling = false;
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
    ...(typeof app.preview === 'function' && { preview: () => app.preview() }),
    // A link to a cell opened (c=): the app scrolls to it and marks it; true when it has the cell.
    ...(typeof app.reveal === 'function' && { reveal: cell => app.reveal(cell) }),
    // Active viewers in the same notebook window (Desktop presence).
    ...(typeof app.presence === 'function' && { presence: viewers => app.presence(viewers) }),
    // Push updates for shared kernel live status (replaces polling).
    ...(typeof app.kernelStatus === 'function' && { kernelStatus: status => app.kernelStatus(status) }),
    save() {
      const doc = read();
      label = describeNotebookChange(last, doc);
      last = doc;
      return encoder.encode(canonicalText(doc));
    },
    async restore(bytes) {
      const doc = ipynbLens.parse(decoder.decode(bytes));
      settling = true;
      last = ipynbLens.document(doc);
      label = '';
      await app.load(JSON.parse(JSON.stringify(last)));
    },
  });
  return {
    kernel: (request, options) => typeof bridge.kernel === 'function'
      ? bridge.kernel(request, options) : Promise.reject(Error('This window has no kernel.')),
    describe: () => label,
    current: read,
    // Ask the Desktop to copy a link to a cell (its id or 0-based index); absent outside a Desktop that offers links.
    ...(typeof bridge.link === 'function' && { link: cell => bridge.link(cell) }),
  };
}
