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
import { canonical, canonicalText, defineLens, describeChange, keyedDelta, orderKeyBetween, textStamp, validOrderKey } from './format-lens.ts';

export const KERNELSPEC = Object.freeze({ name: 'python3', display_name: 'Python 3 (Chronolog OS)', language: 'python' });
const LANGUAGE = Object.freeze({ name: 'python', file_extension: '.py', mimetype: 'text/x-python' });
const cellTypes = new Set(['code', 'markdown', 'raw']);
const cellId = /^[a-zA-Z0-9-_]{1,64}$/u;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
// nbformat stores multiline strings either whole or as a list of lines.
const multiline = (value: unknown): string => Array.isArray(value) ? value.map(String).join('') : typeof value === 'string' ? value : '';

/** A cell as a file, an app or a lens document holds it; `normalizeCells` checks every field. */
export interface NotebookCell {
  id?: string;
  cell_type?: string;
  source?: unknown;
  metadata?: Record<string, unknown>;
  order?: string;
  run?: Record<string, unknown>;
  conflict?: { of?: unknown };
  outputs?: unknown[];
  execution_count?: number | null;
  attachments?: Record<string, unknown>;
}

/** A notebook an app serialized, or nbformat as parsed. */
export interface NotebookScene {
  type?: string;
  nbformat?: number;
  cells?: unknown;
  metadata?: Record<string, unknown>;
  kernel?: unknown;
}

/** The canonical lens document. */
export type NotebookDocument = {
  type: 'ipynb';
  cells: (NotebookCell & { id: string; order: string })[];
  metadata: Record<string, unknown>;
  kernel?: KernelRecord | null;
};

/** The kernel process the outputs came from. */
export interface KernelRecord {
  pid?: string;
  window?: string;
  incarnation?: number;
  step?: number;
  checkpointRoot?: string;
  count?: number;
  implementation?: string;
  python?: string;
  forkedFrom?: unknown;
}

/** A normalized nbformat output. */
export type NotebookOutput = { output_type: string } & Record<string, unknown>;

function normalizeOutput(output: unknown): NotebookOutput | null {
  if (!record(output)) return null;
  const type = output.output_type;
  if (type === 'stream') return { output_type: type, name: output.name === 'stderr' ? 'stderr' : 'stdout', text: multiline(output.text) };
  if (type === 'error') {
    return {
      output_type: type,
      ename: String(output.ename ?? ''),
      evalue: String(output.evalue ?? ''),
      traceback: Array.isArray(output.traceback) ? output.traceback.map(String) : [],
    };
  }
  if (type !== 'display_data' && type !== 'execute_result') return null;
  const data: Record<string, unknown> = {};
  for (const [mime, value] of Object.entries(record(output.data) ? output.data : {})) {
    data[mime] = mime === 'application/json' || /\+json$/u.test(mime) ? value : multiline(value);
  }
  return {
    output_type: type,
    data,
    metadata: record(output.metadata) ? output.metadata : {},
    ...(type === 'execute_result' && { execution_count: Number.isSafeInteger(output.execution_count) ? output.execution_count : null }),
  };
}

// A cell without a valid id (nbformat < 4.5) gets one from its position and
// source, so the same file always reads the same way.
function fallbackId(cell: NotebookCell, index: number, taken: ReadonlySet<string>): string {
  let hash = 0x811c9dc5;
  for (const char of index + ':' + multiline(cell?.source)) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  let id = 'cell-' + (hash >>> 0).toString(36);
  while (taken.has(id)) id += 'x';
  return id;
}

/** The stamp a run records as `run.of`: which source it executed. */
export const sourceStamp = (source: unknown): string => textStamp(String(source ?? ''));

// `n` order keys between two keys (null: open end), short ones first.
function keysBetween(low: string | null, high: string | null, n: number): string[] {
  if (n <= 0) return [];
  if (high === null) {
    const keys: string[] = [];
    for (let i = 0; i < n; i++) keys.push(low = orderKeyBetween(low, null));
    return keys;
  }
  const half = (n - 1) >> 1;
  const middle = orderKeyBetween(low, high);
  return [...keysBetween(low, middle, half), middle, ...keysBetween(middle, high, n - 1 - half)];
}

// The longest run of cells whose order keys already rise in page order keeps
// its keys; every other cell (new, moved, or with a repeated key) gets a fresh
// key between its neighbours. The editor only reorders the list.
function placeCells<Cell extends { order?: unknown }>(cells: Cell[]): (Cell & { order?: unknown })[] {
  const keys = cells.map(cell => validOrderKey(cell.order) ? (cell.order as string) : null);
  const tails: number[] = [];
  const previous: number[] = new Array(cells.length).fill(-1);
  keys.forEach((key, i) => {
    if (key === null) return;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const tail = tails[mid];
      if (tail !== undefined && (keys[tail] as string) < key) low = mid + 1; // only keyed cells are kept
      else high = mid;
    }
    previous[i] = low ? (tails[low - 1] ?? -1) : -1;
    tails[low] = i;
  });
  const keep = new Set<number>();
  for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i] ?? -1) keep.add(i);
  const out: (Cell & { order?: unknown })[] = [];
  for (let i = 0; i < cells.length;) {
    const cell = cells[i];
    if (keep.has(i)) { if (cell) out.push(cell); i++; continue; }
    let j = i;
    while (j < cells.length && !keep.has(j)) j++;
    const fresh = keysBetween((out.at(-1)?.order as string | undefined) ?? null, j < cells.length ? (keys[j] ?? null) : null, j - i);
    for (let k = i; k < j; k++) {
      const current = cells[k];
      if (current) out.push({ ...current, order: fresh[k - i] });
    }
    i = j;
  }
  return out;
}

// A cell's order, run and conflict mark: top-level in the document, under
// metadata.chronolog in an .ipynb file.
function normalizeCells(cells: unknown) {
  const taken = new Set<string>();
  return placeCells(((Array.isArray(cells) ? cells : []).filter(record) as NotebookCell[]).map((cell, index) => {
    const type = cellTypes.has(cell.cell_type as string) ? (cell.cell_type as string) : 'raw';
    const id = typeof cell.id === 'string' && cellId.test(cell.id) && !taken.has(cell.id) ? cell.id : fallbackId(cell, index, taken);
    taken.add(id);
    const { chronolog, ...metadata } = record(cell.metadata) ? cell.metadata : {};
    const { order, run, conflict, ...rest } = record(chronolog) ? chronolog : {};
    if (Object.keys(rest).length) metadata.chronolog = rest;
    const out: NotebookCell & { id: string } = {
      id,
      cell_type: type,
      source: multiline(cell.source),
      metadata,
      order: (cell.order ?? order) as string | undefined,
    };
    const mark = cell.conflict ?? conflict;
    if (record(mark) && typeof mark.of === 'string' && cellId.test(mark.of)) out.conflict = { of: mark.of };
    if (type === 'code') {
      out.outputs = (Array.isArray(cell.outputs) ? cell.outputs : []).map(normalizeOutput).filter((item): item is NotebookOutput => Boolean(item));
      out.execution_count = Number.isSafeInteger(cell.execution_count) ? cell.execution_count : null;
      const ran = cell.run ?? run;
      if (record(ran)) out.run = ran;
    } else if (record(cell.attachments)) out.attachments = cell.attachments;
    return out;
  }));
}

function kernelRecord(value: unknown): KernelRecord | null {
  if (!record(value) || typeof value.pid !== 'string') return null;
  const keep = ['pid', 'window', 'incarnation', 'step', 'checkpointRoot', 'count', 'implementation', 'python', 'forkedFrom'];
  return Object.fromEntries(keep.filter(key => value[key] !== undefined).map(key => [key, value[key]])) as KernelRecord;
}

export const ipynbLens = defineLens<NotebookScene>({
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
      kernel: kernelRecord(notebook?.kernel ?? (chronolog as { kernel?: unknown } | undefined)?.kernel),
    };
  },
});

/** A notebook (nbformat JSON text or object, or a lens document) as a canonical lens document. */
export function fromIpynb(input: unknown): NotebookDocument {
  const notebook = typeof input === 'string' ? JSON.parse(input) : input;
  if (!record(notebook) || (notebook.type !== ipynbLens.type && notebook.nbformat !== 4)) {
    throw Error('This is not an nbformat 4 notebook.');
  }
  return ipynbLens.document(notebook) as NotebookDocument;
}

/** The document as an nbformat 4.5 notebook, with stable key order. */
export function toIpynb(doc: unknown) {
  const { cells, metadata, kernel } = ipynbLens.parse(doc) as NotebookDocument;
  return canonical({
    cells: cells.map(({ order, run, conflict, ...cell }) => ({
      ...cell,
      metadata: {
        ...cell.metadata,
        chronolog: { ...(cell.metadata?.chronolog as Record<string, unknown> | undefined), order, run, conflict },
      },
    })),
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { ...metadata, ...(kernel && { chronolog: { kernel } }) },
  });
}
export const ipynbText = (doc: unknown): string => JSON.stringify(toIpynb(doc), null, 1) + '\n';

const runFields = new Set(['outputs', 'execution_count', 'run']);
function cells(numbers: Iterable<number>): string {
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
export function describeNotebookChange(before: NotebookDocument | null | undefined, after: NotebookDocument): string {
  if (!before) return 'Opened notebook';
  const { collections: { cells: delta }, fields } = keyedDelta(
    ipynbLens.keyed,
    before,
    after,
  );
  const position = (doc: NotebookDocument, id: unknown) => doc.cells.findIndex(cell => cell.id === id) + 1;
  const groups = new Map<string, number[]>();
  const note = (verb: string, number: number) => {
    const numbers = groups.get(verb);
    if (numbers) numbers.push(number);
    else groups.set(verb, [number]);
  };
  const edited = new Set<unknown>();
  if (delta) {
    for (const id of delta.added) note('Added', position(after, id));
    for (const id of delta.removed) note('Deleted', position(before, id));
    for (const [id, names] of delta.changed) {
      // A new order key alone is a move, named below.
      const changed = new Set([...names].filter(field => field !== 'order'));
      if (!changed.size) continue;
      edited.add(id);
      const number = position(after, id);
      const cell = after.cells[number - 1];
      const ran = [...changed].some(field => runFields.has(field));
      if (changed.has('cell_type')) note('Changed the type of', number);
      else if (changed.has('source') && ran) note('Edited and ran', number);
      else if (ran) note(cell?.outputs?.length || cell?.execution_count !== null ? 'Ran' : 'Cleared', number);
      else note('Edited', number);
    }
  }
  const kept = new Set(before.cells.map(cell => cell.id).filter(id => after.cells.some(cell => cell.id === id)));
  const order = (doc: NotebookDocument) => doc.cells.map(cell => cell.id).filter(id => kept.has(id));
  const was = order(before);
  const now = order(after);
  if (was.join() !== now.join()) {
    // The cells whose neighbours changed least: the ones that were dragged.
    const moved = now.filter((id, i) => was.indexOf(id) !== i && !edited.has(id));
    const longest = moved.filter(id => Math.abs(was.indexOf(id) - now.indexOf(id)) === Math.max(...moved.map(m => Math.abs(was.indexOf(m) - now.indexOf(m)))));
    for (const id of longest.slice(0, 1)) note('Moved', position(after, id));
  }
  const rank = (verb: string) => ['Ran', 'Edited and ran', 'Edited', 'Added', 'Deleted', 'Moved', 'Cleared'].indexOf(verb) + 1 || 9;
  const clauses = [...groups].sort(([a], [b]) => rank(a) - rank(b))
    .map(([verb, numbers]) => verb + ' ' + cells(numbers));
  if (fields.has('kernel') && !groups.has('Ran') && !groups.has('Edited and ran')) {
    const kernel = after.kernel;
    clauses.push(!kernel ? 'Ended the kernel' : kernel.forkedFrom && kernel.pid !== before.kernel?.pid ? 'Forked the kernel' : 'Started the kernel');
  }
  if (fields.has('metadata')) clauses.push('Changed notebook settings');
  if (!clauses.length) return describeChange(ipynbLens, before, after);
  const text = clauses.slice(0, 3).map((clause, i) => i && clause[0] ? clause[0].toLowerCase() + clause.slice(1) : clause).join(', ');
  return clauses.length > 3 ? text + ', …' : text;
}

/** The notebook app's side of `connectNotebook`. */
export interface NotebookApp {
  load(doc: NotebookDocument): unknown;
  serialize(): NotebookScene;
  subscribe(onChange: (fingerprint?: unknown) => void): unknown;
  /** A canvas, or null. */
  preview?(): unknown;
  reveal?(cell: unknown): boolean;
  presence?(viewers: unknown): unknown;
  kernelStatus?(status: unknown): unknown;
}

/** The Desktop's bridge, with what only notebooks ask of it. */
export interface NotebookBridge {
  changed(): unknown;
  register(adapter: object): unknown;
  kernel?: (request: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
  link?: (cell: unknown) => unknown;
}

/**
 * App side: join the Desktop bridge. `app` is
 *   { load(doc), serialize() -> notebook, subscribe(onChange(fingerprint?)), preview?() -> canvas | null, reveal?(cell) -> boolean }
 * Returns { kernel(request, { signal }), describe(), current() }. `kernel`
 * sends one run to the window's kernel process through the Desktop; aborting
 * `signal` abandons a run that is not yet signed.
 */
export function connectNotebook(
  app: NotebookApp,
  bridge: NotebookBridge | null | undefined = (globalThis as { chronologDesktop?: NotebookBridge }).chronologDesktop,
) {
  if (!bridge) return null;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let last: NotebookDocument | null = null;
  let label = '';
  let seen: unknown = undefined;
  let settling = false;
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
    ...(typeof app.reveal === 'function' && { reveal: (cell: unknown) => app.reveal?.(cell) }),
    // Active viewers in the same notebook window (Desktop presence).
    ...(typeof app.presence === 'function' && { presence: (viewers: unknown) => app.presence?.(viewers) }),
    // Push updates for shared kernel live status (replaces polling).
    ...(typeof app.kernelStatus === 'function' && { kernelStatus: (status: unknown) => app.kernelStatus?.(status) }),
    save() {
      const doc = read();
      label = describeNotebookChange(last, doc);
      last = doc;
      return encoder.encode(canonicalText(doc));
    },
    async restore(bytes: Uint8Array) {
      const doc = ipynbLens.parse(decoder.decode(bytes));
      settling = true;
      const restored = ipynbLens.document(doc) as NotebookDocument;
      last = restored;
      label = '';
      await app.load(JSON.parse(JSON.stringify(restored)));
    },
  });
  return {
    kernel: (request: unknown, options?: { signal?: AbortSignal }) => typeof bridge.kernel === 'function'
      ? bridge.kernel(request, options)
      : Promise.reject(Error('This window has no kernel.')),
    describe: () => label,
    current: read,
    // Ask the Desktop to copy a link to a cell (its id or 0-based index); absent outside a Desktop that offers links.
    ...(typeof bridge.link === 'function' && { link: (cell: unknown) => bridge.link?.(cell) }),
  };
}
