// Format lenses: a famous app's save format joins the Desktop history, merge and
// labels without app-specific page code. A lens names the keyed collections in
// a document. The checkpoint carries that description, so the page merges any
// lens document through gui-reconcile and the app only supplies:
//   app = { load(doc), serialize() -> doc, subscribe(onChange) }
// Pure and dependency-free: the page bundles it with gui-reconcile and each
// sandboxed app bundles it with its adapter.

/** A JSON record: a lens document, or one item of a collection. @typedef {Record<string, unknown>} Item */
/** Fields an item's `from` field produces together (see `validDerived`). @typedef {{ from: string, fields: readonly string[], stamp: string, latest?: string }} Derived */
/**
 * How one keyed collection merges.
 * @typedef {object} CollectionSpec
 * @property {string} key
 * @property {string} [order] The field holding its fractional order key.
 * @property {boolean} [sorted]
 * @property {readonly string[]} [bookkeeping]
 * @property {Record<string, string>} [sets] Fields merged as sets, each by the named item key.
 * @property {string} [parent]
 * @property {readonly string[]} [quiet]
 * @property {readonly string[]} [text]
 * @property {Derived} [derived]
 * @property {string} [keep]
 */
/** @typedef {Record<string, CollectionSpec>} Keyed */
/** How a document field outside the collections merges. @typedef {'keys' | { latest: string }} MergeRule */
/**
 * The words of one collection's history labels. `any`: each lens states its own item and document
 * shapes, and a callback typed for one must fit here.
 * @typedef {object} Labels
 * @property {boolean} [silent]
 * @property {string} [many]
 * @property {(noun: string) => string | undefined} [plural]
 * @property {(item: any) => string} [noun]
 * @property {(item: any, doc: any) => unknown} [name]
 */
/** @typedef {readonly [fields: readonly string[], verb: string]} Verb */
/** @typedef {(field: string, before: unknown, after: unknown) => string | null | undefined} FieldLabel */
/**
 * A checkpoint format (`defineLens`).
 * @template [Scene=Item]
 * @typedef {object} Lens
 * @property {string} type
 * @property {number} version
 * @property {Keyed} keyed
 * @property {Record<string, MergeRule> | undefined} merge
 * @property {Record<string, Labels>} labels
 * @property {readonly Verb[]} verbs
 * @property {FieldLabel | undefined} fieldLabel
 * @property {string} title
 * @property {string} scope
 * @property {(scene: Scene) => Item} document The canonical document of a scene.
 * @property {(text: unknown) => Item} parse Checks a checkpoint; throws when it is not this format's.
 */

/** @returns {value is Item} */
const record = (/** @type {unknown} */ value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const identity = (/** @type {unknown} */ value) => typeof value === 'string' ? value.length > 0 && value.length <= 256 : Number.isSafeInteger(value);
const conflictLimit = 12;

// Stable key order, no undefined members. Arrays keep their order.
/** @param {unknown} value @returns {unknown} */
export function canonical(value, depth = 0) {
  if (depth > 64) throw Error('Document is too deep.');
  if (Array.isArray(value)) return value.map(item => item === undefined ? null : canonical(item, depth + 1));
  if (!record(value)) {
    if (typeof value === 'number' && !Number.isFinite(value)) return null;
    return value;
  }
  /** @type {Item} */
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined && typeof value[key] !== 'function') out[key] = canonical(value[key], depth + 1);
  }
  return out;
}
export const canonicalText = (/** @type {unknown} */ value) => JSON.stringify(canonical(value));
const spelling = (/** @type {unknown} */ value) => JSON.stringify(canonical(value));
const same = (/** @type {unknown} */ a, /** @type {unknown} */ b) => a === b || spelling(a) === spelling(b);

/** @param {string} text */
function hash32(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 1);
}

// A 64-bit stamp of a text (two 32-bit lanes, base 36). Names which text a derived value
// came from, e.g. the source a run executed; the same on every peer.
/** @param {string} text */
export function textStamp(text) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (b >>> 0).toString(36).padStart(7, '0') + (a >>> 0).toString(36).padStart(7, '0');
}

// Three-way text merge: diff3 over lines, then a character merge inside a hunk both sides
// changed. Two insertions at one place both stay, in text order (the same for either
// argument order). Returns {value, conflict}; a conflict keeps the shared text unless
// `ordered`, when the later edit (mine) owns the hunk.
const textLines = (/** @type {string} */ text) => text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
/** @param {readonly string[]} a @param {readonly string[]} b */
function lineMatches(a, b) {
  const map = new Array(a.length).fill(-1);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) { map[start] = start; start++; }
  let ea = a.length, eb = b.length;
  while (ea > start && eb > start && a[ea - 1] === b[eb - 1]) map[--ea] = --eb;
  const n = ea - start, m = eb - start;
  // A very long changed middle stays one hunk rather than a quadratic table.
  if (!n || !m || n * m > 1 << 20) return map;
  const width = m + 1, table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    table[i * width + j] = a[start + i] === b[start + j] ? table[(i + 1) * width + j + 1] + 1
      : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[start + i] === b[start + j]) { map[start + i] = start + j; i++; j++; }
    else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i++;
    else j++;
  }
  return map;
}
/** @param {string} base @param {string} text */
function textSplice(base, text) {
  let start = 0, end = 0;
  const limit = Math.min(base.length, text.length);
  while (start < limit && base[start] === text[start]) start++;
  while (end < limit - start && base[base.length - 1 - end] === text[text.length - 1 - end]) end++;
  return { start, end: base.length - end, text: text.slice(start, text.length - end) };
}
/** @param {string} x @param {string} y */
function bothInserted(x, y) {
  const [first, second] = [x, y].sort();
  return first && second && !first.endsWith('\n') && !second.startsWith('\n') ? first + '\n' + second : first + second;
}
/** @param {string} b @param {string} m @param {string} t @param {boolean} ordered */
function mergeHunk(b, m, t, ordered) {
  if (m === b || m === t) return { value: t, conflict: false };
  if (t === b) return { value: m, conflict: false };
  if (!b) return { value: ordered ? t + m : bothInserted(m, t), conflict: false };
  const [first, second] = [textSplice(b, m), textSplice(b, t)].sort((x, y) => x.start - y.start || x.end - y.end);
  if (first.start === first.end && second.start === second.end && first.start === second.start)
    return { value: b.slice(0, first.start) + (ordered ? second.text + first.text : bothInserted(first.text, second.text)) +
      b.slice(first.start), conflict: false };
  if (first.end > second.start || first.start === second.start || (first.end === second.start && second.start === second.end))
    return { value: ordered ? m : t, conflict: !ordered };
  return { value: b.slice(0, first.start) + first.text + b.slice(first.end, second.start) + second.text + b.slice(second.end),
    conflict: false };
}
/**
 * @param {string} base
 * @param {string} mine
 * @param {string} theirs
 * @param {{ ordered?: boolean }} [options]
 * @returns {{ value: string, conflict: boolean }}
 */
export function mergeText(base, mine, theirs, { ordered = false } = {}) {
  if (mine === base || mine === theirs) return { value: theirs, conflict: false };
  if (theirs === base) return { value: mine, conflict: false };
  const B = textLines(base), M = textLines(mine), T = textLines(theirs);
  const toMine = lineMatches(B, M), toTheirs = lineMatches(B, T);
  /** @type {string[]} */
  const out = [];
  let conflict = false, i = 0, mi = 0, ti = 0;
  const hunk = (/** @type {number} */ bEnd, /** @type {number} */ mEnd, /** @type {number} */ tEnd) => {
    const merged = mergeHunk(B.slice(i, bEnd).join(''), M.slice(mi, mEnd).join(''), T.slice(ti, tEnd).join(''), ordered);
    conflict ||= merged.conflict;
    out.push(merged.value);
  };
  for (;;) {
    while (i < B.length && toMine[i] === mi && toTheirs[i] === ti) { out.push(B[i]); i++; mi++; ti++; }
    let k = i;
    while (k < B.length && (toMine[k] < 0 || toTheirs[k] < 0)) k++;
    if (k >= B.length) { hunk(B.length, M.length, T.length); break; }
    hunk(k, toMine[k], toTheirs[k]);
    i = k; mi = toMine[k]; ti = toTheirs[k];
  }
  return { value: out.join(''), conflict };
}

// Fractional order keys, base 62, as in the fractional-indexing package
// (David Greenspan's algorithm, CC0) that Excalidraw uses for `index`.
const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const SMALLEST = 'A' + '0'.repeat(26);
/** @param {string} a @param {string | null} b @returns {string} */
function midpoint(a, b) {
  if (b !== null && a >= b) throw Error('Order keys out of order.');
  if (a.endsWith('0') || (b && b.endsWith('0'))) throw Error('Order key has a trailing zero.');
  if (b) {
    let n = 0;
    while ((a[n] || '0') === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const low = a ? DIGITS.indexOf(a[0]) : 0;
  const high = b !== null ? DIGITS.indexOf(b[0]) : DIGITS.length;
  if (high - low > 1) return DIGITS[Math.round((low + high) / 2)];
  if (b && b.length > 1) return b.slice(0, 1);
  return DIGITS[low] + midpoint(a.slice(1), null);
}
/** @param {string} head */
function integerLength(head) {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 97 + 2;
  if (head >= 'A' && head <= 'Z') return 90 - head.charCodeAt(0) + 2;
  throw Error('Invalid order key.');
}
/** @param {string} key */
function integerPart(key) {
  const length = integerLength(key[0]);
  if (length > key.length) throw Error('Invalid order key.');
  return key.slice(0, length);
}
/** @param {unknown} key @returns {key is string} */
export function validOrderKey(key) {
  if (typeof key !== 'string' || !key || key === SMALLEST || /[^0-9A-Za-z]/.test(key)) return false;
  try {
    const head = integerPart(key);
    return !key.slice(head.length).endsWith('0');
  } catch { return false; }
}
/** @param {string} integer @param {boolean} up */
function step(integer, up) {
  const [head, ...digits] = integer.split('');
  let carry = true;
  for (let i = digits.length - 1; carry && i >= 0; i--) {
    const d = DIGITS.indexOf(digits[i]) + (up ? 1 : -1);
    if (d === DIGITS.length) digits[i] = '0';
    else if (d === -1) digits[i] = /** @type {string} */ (DIGITS.at(-1));
    else { digits[i] = DIGITS[d]; carry = false; }
  }
  if (!carry) return head + digits.join('');
  if (up) {
    if (head === 'Z') return 'a0';
    if (head === 'z') return null;
    const next = String.fromCharCode(head.charCodeAt(0) + 1);
    if (next > 'a') digits.push('0'); else digits.pop();
    return next + digits.join('');
  }
  if (head === 'a') return 'Z' + DIGITS.at(-1);
  if (head === 'A') return null;
  const next = String.fromCharCode(head.charCodeAt(0) - 1);
  if (next < 'Z') digits.push(/** @type {string} */ (DIGITS.at(-1))); else digits.pop();
  return next + digits.join('');
}
/** @param {string | null} a @param {string | null} b @returns {string} */
export function orderKeyBetween(a, b) {
  for (const key of [a, b]) if (key !== null && !validOrderKey(key)) throw Error('Invalid order key.');
  if (a !== null && b !== null && a >= b) throw Error('Order keys out of order.');
  if (a === null) {
    if (b === null) return 'a0';
    const head = integerPart(b), fraction = b.slice(head.length);
    if (head === SMALLEST) return head + midpoint('', fraction);
    if (head < b) return head;
    const lower = step(head, false);
    if (lower === null) throw Error('No order key below the first one.');
    return lower;
  }
  const head = integerPart(a), fraction = a.slice(head.length);
  if (b === null) return step(head, true) ?? head + midpoint(fraction, null);
  const other = integerPart(b);
  if (head === other) return head + midpoint(fraction, b.slice(other.length));
  const next = step(head, true);
  if (next === null) throw Error('No order key above the last one.');
  return next < b ? next : head + midpoint(fraction, null);
}

/** Called with each conflict found. @typedef {(reason: string) => void} Reject */
/** @typedef {{ added: unknown[], removed: unknown[], changed: Map<unknown, Set<string>> }} CollectionDelta */
/** @typedef {{ collections: Record<string, CollectionDelta>, fields: Set<string> }} Delta */
/**
 * The app's side of `connectLens`.
 * @typedef {object} LensApp
 * @property {(doc: Item) => unknown} load
 * @property {() => unknown} serialize The scene; may return live objects.
 * @property {(onChange: (fingerprint?: unknown) => void) => unknown} subscribe
 * @property {(progress?: unknown) => Promise<unknown> | null | undefined} [waitForGesture] A promise during an edit, null when idle.
 */
/**
 * The Desktop's bridge.
 * @typedef {object} DesktopBridge
 * @property {() => unknown} changed
 * @property {(adapter: { mode: 'project', label: () => string, describe: () => { summary: string, scope: string }, observe: () => string, save: () => Uint8Array, restore: (bytes: Uint8Array, progress?: unknown) => Promise<{ localChanges: true } | undefined> }) => unknown} register
 */

// The description stored in the document. Only JSON, so the page can merge
// without app code and every peer reads the same rules from the checkpoint.
/** @param {Record<string, CollectionSpec>} collections @returns {Keyed} */
function describeCollections(collections) {
  /** @type {Keyed} */
  const keyed = {};
  for (const [name, spec] of Object.entries(collections)) {
    if (!identity(name) || !spec || typeof spec.key !== 'string') throw Error('Invalid keyed collection ' + name);
    keyed[name] = /** @type {CollectionSpec} */ (canonical({
      key: spec.key,
      order: spec.order ?? undefined,
      sorted: spec.sorted ? true : undefined,
      bookkeeping: spec.bookkeeping?.length ? [...spec.bookkeeping] : undefined,
      sets: spec.sets && Object.keys(spec.sets).length ? {...spec.sets} : undefined,
      parent: spec.parent ?? undefined,
      quiet: spec.quiet?.length ? [...spec.quiet] : undefined,
      text: spec.text?.length ? [...spec.text] : undefined,
      derived: spec.derived ? { ...spec.derived, fields: [...spec.derived.fields] } : undefined,
      keep: spec.keep ?? undefined,
    }));
  }
  return keyed;
}

/** @returns {value is string[]} */
const strings = (/** @type {unknown} */ value) => Array.isArray(value) && value.every(item => typeof item === 'string');
const optionalString = (/** @type {unknown} */ value) => value === undefined || typeof value === 'string';
// A collection spec may also say:
//   text: [field]   merged as text (mergeText) when both sides change it
//   derived: {from, fields, stamp, latest?}  fields produced together from `from` (a run's
//     outputs from a cell's source). They move as one group from one side: the side whose
//     `stamp` path names the merged `from` text, then the larger `latest` path, then the
//     larger spelling. A group whose stamp names an older text is kept, and reads as stale.
//   keep: field     never refuse an item: an item both sides changed in one place stays as the
//     shared copy, with mine beside it under a new id whose `keep` field is {of: id}; an
//     item deleted on one side and edited on the other stays; a move on both takes the
//     larger order key. Requires `order`.
/** @param {unknown} value */
function validDerived(value) {
  return value === undefined || (record(value) && typeof value.from === 'string' && strings(value.fields) &&
    value.fields.length > 0 && typeof value.stamp === 'string' && optionalString(value.latest));
}

// Document fields outside the collections can name their own merge in `merge`:
//   'keys'           merge a record key by key
//   {latest: path}   both changed: the value with the larger number at path, then the larger spelling
/**
 * The document's merge rules; null when they are invalid.
 * @param {Item | null | undefined} doc
 * @returns {Record<string, MergeRule> | null}
 */
function mergeRules(doc) {
  if (doc?.merge === undefined) return {};
  if (!record(doc.merge)) return null;
  for (const rule of Object.values(doc.merge))
    if (rule !== 'keys' && !(record(rule) && typeof rule.latest === 'string')) return null;
  return /** @type {Record<string, MergeRule>} */ (doc.merge);
}
const valueAt = (/** @type {unknown} */ value, /** @type {string} */ path) => path.split('.').reduce((item, key) => record(item) ? item[key] : undefined, value);
/**
 * @template T
 * @param {T} a
 * @param {T} b
 * @param {string} [path]
 * @returns {T}
 */
function larger(a, b, path) {
  const x = path ? valueAt(a, path) : undefined, y = path ? valueAt(b, path) : undefined;
  if (typeof x === 'number' && typeof y === 'number' && x !== y) return x > y ? a : b;
  return (spelling(a) ?? '') >= (spelling(b) ?? '') ? a : b;
}
/**
 * @param {MergeRule} rule
 * @param {unknown} b
 * @param {unknown} m
 * @param {unknown} t
 * @param {boolean} ordered
 * @returns {{ value: unknown } | null}
 */
function mergeByRule(rule, b, m, t, ordered) {
  if (ordered) return { value: m };
  if (rule !== 'keys') return { value: larger(m, t, rule.latest) };
  if (![b ?? {}, m, t].every(record)) return null;
  const [base, mine, theirs] = /** @type {[Item | null | undefined, Item, Item]} */ ([b, m, t]);
  /** @type {Item} */
  const out = {};
  for (const key of new Set([...Object.keys(base ?? {}), ...Object.keys(mine), ...Object.keys(theirs)])) {
    const [bv, mv, tv] = [base?.[key], mine[key], theirs[key]];
    let value;
    if (same(mv, bv) || same(mv, tv)) value = tv;
    else if (same(tv, bv)) value = mv;
    else return null;
    if (value !== undefined) out[key] = value;
  }
  return { value: out };
}

/**
 * The document's description of its keyed collections, or null when it has no valid one.
 * @param {unknown} doc
 * @returns {Keyed | null}
 */
export function keyedDescriptor(doc) {
  if (!record(doc) || !record(doc.keyed)) return null;
  const keyed = doc.keyed;
  const names = Object.keys(keyed);
  if (!names.length || names.length > 16) return null;
  for (const name of names) {
    const spec = keyed[name];
    if (!record(spec) || typeof spec.key !== 'string' || name === 'keyed' ||
        (spec.order !== undefined && typeof spec.order !== 'string') ||
        (spec.bookkeeping !== undefined && !(Array.isArray(spec.bookkeeping) && spec.bookkeeping.every(f => typeof f === 'string'))) ||
        (spec.quiet !== undefined && !(Array.isArray(spec.quiet) && spec.quiet.every(f => typeof f === 'string'))) ||
        (spec.sets !== undefined && !(record(spec.sets) && Object.values(spec.sets).every(f => typeof f === 'string'))) ||
        (spec.parent !== undefined && typeof spec.parent !== 'string') ||
        (spec.text !== undefined && !strings(spec.text)) || !validDerived(spec.derived) ||
        (spec.keep !== undefined && (typeof spec.keep !== 'string' || typeof spec.order !== 'string')) ||
        (doc[name] !== undefined && !Array.isArray(doc[name]))) return null;
  }
  return /** @type {Keyed} */ (keyed);
}

/**
 * A lens over one save format.
 * @template {object} [Scene=Item] What `persist` takes: the app's own scene.
 * @param {object} lens
 * @param {string} lens.type
 * @param {number} [lens.version]
 * @param {Record<string, CollectionSpec>} lens.collections
 * @param {Record<string, MergeRule>} [lens.fields]
 * @param {(scene: Scene) => unknown} [lens.persist]
 * @param {Record<string, Labels>} [lens.labels]
 * @param {readonly Verb[]} [lens.verbs]
 * @param {FieldLabel} [lens.fieldLabel]
 * @param {string} [lens.title]
 * @param {string} [lens.scope]
 * @returns {Readonly<Lens<Scene>>}
 */
export function defineLens({ type, version = 1, collections, fields, persist = doc => doc, labels = {}, verbs = [],
  fieldLabel, title = 'Document', scope = title }) {
  if (typeof type !== 'string' || !type) throw Error('A lens needs a document type.');
  const keyed = describeCollections(collections);
  const merge = fields && Object.keys(fields).length ? canonical(fields) : undefined;
  if (!keyedDescriptor({ keyed }) || (merge && !mergeRules({ merge }))) throw Error('Invalid merge description.');
  // Canonical document: stable key order, volatile state removed by `persist`,
  // and each collection in its declared order.
  function document(/** @type {Scene} */ scene) {
    const body = canonical(persist(scene));
    if (!record(body)) throw Error('A lens document is an object.');
    /** @type {Item} */
    const doc = {...body, type, version, keyed, merge};
    for (const [name, spec] of Object.entries(keyed)) {
      const items = /** @type {Item[]} */ (doc[name] ?? []);
      if (!Array.isArray(items)) throw Error('Expected a list of ' + name);
      if (spec.order || spec.sorted) {
        const at = spec.order ?? spec.key;
        doc[name] = [...items].sort((a, b) => compareKeys(a[at], b[at]) || compareKeys(a[spec.key], b[spec.key]));
      } else doc[name] = items;
    }
    return /** @type {Item} */ (canonical(doc));
  }
  function parse(/** @type {unknown} */ text) {
    const doc = typeof text === 'string' ? JSON.parse(text) : text;
    if (!record(doc) || doc.type !== type || doc.version !== version || !same(doc.keyed, keyed) || !same(doc.merge, merge))
      throw Error('This is not a ' + title.toLowerCase() + ' checkpoint.');
    for (const name of Object.keys(keyed)) {
      const spec = keyed[name];
      const items = /** @type {Item[]} */ (doc[name] ?? []);
      if (!Array.isArray(items) || new Set(items.map(item => item?.[spec.key])).size !== items.length ||
          !items.every(item => record(item) && identity(item[spec.key])))
        throw Error('Invalid ' + name + ' in the checkpoint.');
    }
    return doc;
  }
  return Object.freeze({ type, version, keyed, merge: /** @type {Record<string, MergeRule> | undefined} */ (merge), labels, verbs, fieldLabel, title, scope, document, parse });
}

/** @param {unknown} a @param {unknown} b */
function compareKeys(a, b) {
  if (a === b) return 0;
  if (a === undefined || a === null) return 1;
  if (b === undefined || b === null) return -1;
  // Order keys and item ids: strings or numbers
  return typeof a === typeof b ? (/** @type {string} */ (a) < /** @type {string} */ (b) ? -1 : 1) : (typeof a < typeof b ? -1 : 1);
}

// Content compare: bookkeeping (version stamps, timestamps) never makes an edit.
/** @param {Item} item @param {CollectionSpec} spec */
function content(item, spec) {
  if (!spec.bookkeeping?.length) return spelling(item);
  const copy = {...item};
  for (const field of spec.bookkeeping) delete copy[field];
  return spelling(copy);
}
const index = (/** @type {readonly Item[]} */ items, /** @type {string} */ key) => new Map(items.map(item => [item[key], item]));

/** @param {Item} before @param {Item} after @param {CollectionSpec} spec */
function changedFields(before, after, spec) {
  /** @type {Set<string>} */
  const fields = new Set();
  const skip = new Set(spec.bookkeeping ?? []);
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!skip.has(field) && !same(before[field], after[field])) fields.add(field);
  }
  return fields;
}

// Per collection: added, removed and changed ids with their changed fields.
/**
 * @param {Keyed} keyed
 * @param {Item | null | undefined} before
 * @param {Item | null | undefined} after
 * @returns {Delta}
 */
export function keyedDelta(keyed, before, after) {
  /** @type {Delta['collections']} */
  const delta = {};
  for (const [name, spec] of Object.entries(keyed)) {
    const a = index(/** @type {Item[]} */ (before?.[name] ?? []), spec.key), b = index(/** @type {Item[]} */ (after?.[name] ?? []), spec.key);
    /** @type {CollectionDelta} */
    const entry = { added: [], removed: [], changed: new Map() };
    for (const [id, item] of b) {
      if (!a.has(id)) entry.added.push(id);
      else if (content(/** @type {Item} */ (a.get(id)), spec) !== content(item, spec)) entry.changed.set(id, changedFields(/** @type {Item} */ (a.get(id)), item, spec));
    }
    for (const id of a.keys()) if (!b.has(id)) entry.removed.push(id);
    delta[name] = entry;
  }
  /** @type {Set<string>} */
  const fields = new Set();
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    if (!Object.hasOwn(keyed, key) && key !== 'keyed' && !same(before?.[key], after?.[key])) fields.add(key);
  }
  return { collections: delta, fields };
}

/** @param {CollectionDelta} entry */
function touched(entry) {
  /** @type {Map<unknown, Set<string> | null>} */
  const ids = new Map();
  for (const id of entry.added) ids.set(id, null);
  for (const id of entry.removed) ids.set(id, null);
  for (const [id, fields] of entry.changed) ids.set(id, fields);
  return ids;
}

/** @param {unknown} base @param {unknown} mine @param {unknown} theirs @param {string} [key] */
function setMerge(base, mine, theirs, key) {
  const list = (/** @type {unknown} */ value) => /** @type {unknown[]} */ (Array.isArray(value) ? value : []);
  const id = (/** @type {unknown} */ item) => record(item) && key ? item[key] : spelling(item);
  const before = new Set(list(base).map(id)), mineIds = new Set(list(mine).map(id));
  const out = list(theirs).filter(item => before.has(id(item)) ? mineIds.has(id(item)) : true);
  const present = new Set(out.map(id));
  for (const item of list(mine)) if (!before.has(id(item)) && !present.has(id(item))) { out.push(item); present.add(id(item)); }
  if (out.length) return out;
  return Array.isArray(theirs) ? theirs.filter(() => false) : theirs === null || theirs === undefined ? theirs : [];
}

// A derived group (spec.derived) moves whole from one side: see validDerived.
/** @param {Item} b @param {Item} m @param {Item} t @param {unknown} from @param {Derived} derived @param {boolean} ordered */
function derivedGroup(b, m, t, from, derived, ordered) {
  const pick = (/** @type {Item} */ side) => Object.fromEntries(derived.fields.map(field => [field, side[field]]));
  const [gb, gm, gt] = [b, m, t].map(pick);
  if (same(gm, gb) || same(gm, gt)) return gt;
  if (same(gt, gb)) return gm;
  if (ordered) return gm;
  const want = typeof from === 'string' ? textStamp(from) : null;
  const fresh = (/** @type {Item} */ group) => want !== null && valueAt(group, derived.stamp) === want;
  if (fresh(gm) !== fresh(gt)) return fresh(gm) ? gm : gt;
  return larger(gm, gt, derived.latest);
}

/**
 * @param {Item} b
 * @param {Item} m
 * @param {Item} t
 * @param {CollectionSpec} spec
 * @param {boolean} ordered
 * @param {string} at
 * @param {Reject} reject
 * @returns {Item | null} Null on a conflict.
 */
function mergeItem(b, m, t, spec, ordered, at, reject) {
  const derived = spec.derived;
  const skip = new Set([...(spec.bookkeeping ?? []), ...(derived?.fields ?? [])]);
  const sets = spec.sets ?? {};
  const text = new Set(spec.text ?? []);
  /** @type {Item} */
  const out = {};
  let clean = true;
  for (const field of new Set([...Object.keys(b), ...Object.keys(m), ...Object.keys(t)])) {
    if (skip.has(field)) continue;
    const [bv, mv, tv] = [b[field], m[field], t[field]];
    let value;
    if (same(mv, bv) || same(mv, tv)) value = tv;
    else if (same(tv, bv)) value = mv;
    else if (text.has(field) && [bv, mv, tv].every(item => typeof item === 'string')) {
      const merged = mergeText(/** @type {string} */ (bv), /** @type {string} */ (mv), /** @type {string} */ (tv), { ordered });
      if (merged.conflict) { clean = false; reject(at + ' · both changed ' + field); }
      value = merged.value;
    } else if (spec.keep && field === spec.order && validOrderKey(mv) && validOrderKey(tv)) value = ordered || /** @type {string} */ (mv) > tv ? mv : tv;
    else if (Object.hasOwn(sets, field)) value = setMerge(bv, mv, tv, sets[field]);
    else if (ordered) value = mv;
    else { clean = false; reject(at + ' · both changed ' + field); value = tv; }
    if (value !== undefined) out[field] = value;
  }
  if (derived) {
    for (const [field, value] of Object.entries(derivedGroup(b, m, t, out[derived.from], derived, ordered)))
      if (value !== undefined) out[field] = value;
  }
  return clean ? out : null;
}

// Under `keep`, my version of an item both sides changed in one place stays beside the shared
// one: the same content under an id named for it, marked {of: id}.
/** @param {unknown} id @param {Item} mine @param {CollectionSpec} spec a `keep` collection's */
function keptBeside(id, mine, spec) {
  const keep = /** @type {string} */ (spec.keep);
  const body = content({ ...mine, [spec.key]: null, [keep]: null, ...(spec.order && { [spec.order]: null }) }, spec);
  const copy = String(id).slice(0, 52) + '-' + textStamp(body).slice(0, 11);
  return { ...mine, [spec.key]: copy, [keep]: { of: id } };
}

// Keep exact items when the result equals a side. A new combination gets the
// next version stamp so version-ordered consumers see a fresh edit.
/**
 * @param {Item} result
 * @param {readonly (Item | null | undefined)[]} sides base, mine, theirs
 * @param {CollectionSpec} spec
 * @returns {Item}
 */
function stamp(result, sides, spec) {
  const [, m, t] = sides;
  const text = content(result, spec);
  if (t && content(t, spec) === text) return t;
  if (m && content(m, spec) === text && (!t || !(Number(t.version) > Number(m.version)))) return m;
  const bookkeeping = spec.bookkeeping ?? [];
  const out = {...result};
  for (const field of bookkeeping) {
    const values = sides.map(side => side?.[field]).filter(/** @returns {value is number} */ value => typeof value === 'number');
    if (!values.length) continue;
    if (/nonce/i.test(field)) out[field] = hash32(text);
    else if (field === 'version') out[field] = Math.max(...values) + 1;
    else out[field] = Math.max(...values);
  }
  return out;
}

/**
 * @param {string} name
 * @param {CollectionSpec} spec
 * @param {Item[]} bases
 * @param {Item[]} mines
 * @param {Item[]} theirs
 * @param {boolean} ordered
 * @param {Reject} reject
 */
function mergeCollection(name, spec, bases, mines, theirs, ordered, reject) {
  const key = spec.key;
  for (const [label, list] of /** @type {const} */ ([['original', bases], ['your', mines], ['shared', theirs]])) {
    if (!Array.isArray(list) || !list.every(item => record(item) && identity(item[key])) ||
        new Set(list.map(item => item[key])).size !== list.length) {
      reject(name + ' · ' + label + ' items have no unique ' + key);
      return { value: theirs, overlap: [] };
    }
  }
  const B = index(bases, key), M = index(mines, key), T = index(theirs, key);
  /** @type {Map<unknown, Item>} */
  const result = new Map();
  /** @type {unknown[]} */
  const overlap = [];
  /** @type {Item[]} */
  const beside = [];
  // Under `keep` an item conflict is resolved, never refused.
  const refuse = spec.keep ? () => {} : reject;
  const ids = [...theirs.map(item => item[key]), ...mines.map(item => item[key]).filter(id => !T.has(id)),
    ...bases.map(item => item[key]).filter(id => !T.has(id) && !M.has(id))];
  for (const id of ids) {
    const b = B.get(id), m = M.get(id), t = T.get(id);
    const at = name + ' ' + id;
    const edited = (/** @type {Item | undefined} */ side) => side && b && content(side, spec) !== content(b, spec);
    // A new order key alone (a reorder, or a merge moving an insert) never
    // keeps a deleted item alive.
    // Under `keep` a run alone (a derived group) does not keep it alive either.
    const plain = (/** @type {Item} */ side) => {
      const copy = {...side};
      if (spec.order) copy[spec.order] = null;
      if (spec.keep) for (const field of spec.derived?.fields ?? []) delete copy[field];
      return content(copy, spec);
    };
    // `edited` saw both
    const kept = (/** @type {Item | undefined} */ side) => edited(side) && plain(/** @type {Item} */ (side)) !== plain(/** @type {Item} */ (b));
    if (b) {
      if (!m && !t) continue;
      if (!m) {
        if (kept(t) && !ordered) { overlap.push(id); refuse(at + ' · deleted here, edited in the shared copy'); result.set(id, /** @type {Item} */ (t)); }
        else if (kept(t)) overlap.push(id);
        continue;
      }
      if (!t) {
        if (kept(m)) {
          overlap.push(id);
          refuse(at + ' · edited here, deleted in the shared copy');
          if (spec.keep) result.set(id, m);
        }
        continue;
      }
      if (!edited(m)) { result.set(id, t); continue; }
      if (!edited(t) || content(m, spec) === content(/** @type {Item} */ (t), spec)) { result.set(id, stamp(m, [b, m, t], spec)); continue; }
      overlap.push(id);
      const merged = mergeItem(b, m, /** @type {Item} */ (t), spec, ordered, at, refuse);
      result.set(id, merged ? stamp(merged, [b, m, t], spec) : t);
      if (!merged && spec.keep) beside.push(keptBeside(id, m, spec));
    } else if (m && t) {
      if (content(m, spec) !== content(t, spec)) {
        overlap.push(id);
        refuse(at + ' · added twice with different content');
        if (spec.keep) beside.push(keptBeside(id, m, spec));
      }
      result.set(id, t);
    } else result.set(id, /** @type {Item} */ (m ?? t));
  }
  for (const item of beside) if (!result.has(item[key])) result.set(item[key], item);
  let value;
  if (spec.order) value = orderByKey([...result.values()], spec, T);
  else if (spec.sorted) value = [...result.values()].sort((a, b) => compareKeys(a[key], b[key]));
  else value = orderByAnchor(result, bases, mines, theirs, key, ordered, name, reject);
  return { value, overlap, kept: spec.keep ? overlap.length > 0 && (beside.length > 0 ||
    overlap.some(id => result.has(id) && (!M.has(id) || !T.has(id)))) : false };
}

// Sort by fractional key. Equal or invalid keys (two peers inserting at the
// same place) get a fresh key between their neighbours, shared copy first;
// under `keep`, by id, so either argument order gives the same document.
/** @param {Item[]} items @param {CollectionSpec} spec an ordered collection's @param {Map<unknown, Item>} T */
function orderByKey(items, spec, T) {
  const at = /** @type {string} */ (spec.order), key = spec.key;
  const valid = (/** @type {Item} */ item) => validOrderKey(item[at]);
  // Valid keys are strings
  const keyOf = (/** @type {Item} */ item) => /** @type {string} */ (item[at]);
  const shared = (/** @type {Item} */ item) => spec.keep || T.get(item[key]) === item ? 0 : 1;
  const sorted = items.filter(valid).sort((a, b) => compareKeys(a[at], b[at]) ||
    shared(a) - shared(b) || compareKeys(a[key], b[key]));
  const unordered = items.filter(item => !valid(item));
  /** @type {Item[]} */
  const out = [];
  /** @type {string | null} */
  let previous = null;
  for (let i = 0; i < sorted.length; i++) {
    let item = sorted[i];
    if (previous !== null && keyOf(item) <= previous) {
      const after = previous;
      const next = sorted.slice(i + 1).map(keyOf).find(value => value > after) ?? null;
      item = stamp({...item, [at]: orderKeyBetween(previous, next)}, [item], spec);
    }
    out.push(item);
    previous = keyOf(item);
  }
  for (const item of unordered) {
    const fresh = {...item, [at]: orderKeyBetween(previous, null)};
    out.push(stamp(fresh, [item], spec));
    previous = keyOf(fresh);
  }
  return out;
}

// No order key: keep the shared order, adopt a one-sided reorder, and insert
// each new item after its nearest surviving predecessor.
/**
 * @param {Map<unknown, Item>} result
 * @param {Item[]} bases
 * @param {Item[]} mines
 * @param {Item[]} theirs
 * @param {string} key
 * @param {boolean} ordered
 * @param {string} name
 * @param {Reject} reject
 */
function orderByAnchor(result, bases, mines, theirs, key, ordered, name, reject) {
  const sequence = (/** @type {Item[]} */ list) => list.map(item => item[key]).filter(id => bases.some(b => b[key] === id) && result.has(id));
  const base = sequence(bases), mine = sequence(mines), shared = sequence(theirs);
  const mineMoved = !same(mine.filter(id => shared.includes(id)), base.filter(id => mine.includes(id) && shared.includes(id)));
  const sharedMoved = !same(shared.filter(id => mine.includes(id)), base.filter(id => mine.includes(id) && shared.includes(id)));
  let order = theirs.map(item => item[key]).filter(id => result.has(id));
  if (mineMoved && sharedMoved && !ordered && !same(mine.filter(id => shared.includes(id)), shared.filter(id => mine.includes(id))))
    reject(name + ' · both changed the order');
  else if (mineMoved) {
    const moved = mines.map(item => item[key]).filter(id => result.has(id) && theirs.some(t => t[key] === id));
    const queue = [...moved];
    order = order.map(id => moved.includes(id) ? queue.shift() : id);
  }
  for (const [position, item] of mines.entries()) {
    const id = item[key];
    if (order.includes(id) || !result.has(id)) continue;
    let anchor = -1;
    for (let i = position - 1; i >= 0; i--) {
      const at = order.indexOf(mines[i][key]);
      if (at >= 0) { anchor = at; break; }
    }
    order.splice(anchor + 1, 0, id);
  }
  return order.map(id => /** @type {Item} */ (result.get(id)));
}

// Three-way merge of a lens document. Returns {value, conflicts, decision}:
// decision 'disjoint' when the two edits touch different items and fields,
// 'fields' when they share items but not fields, 'kept' when a `keep`
// collection kept both versions of an item (or an edited item the other side
// deleted), 'conflict' otherwise.
/**
 * @param {Item} base
 * @param {Item} mine
 * @param {Item} theirs
 * @param {{ ordered?: boolean }} [options]
 * @returns {{ value: Item, conflicts: string[], decision: 'disjoint' | 'fields' | 'kept' | 'conflict' }}
 */
export function mergeKeyedDocument(base, mine, theirs, { ordered = false } = {}) {
  /** @type {string[]} */
  const conflicts = [];
  const reject = (/** @type {string} */ reason) => { if (conflicts.length < conflictLimit) conflicts.push(reason); };
  const keyed = keyedDescriptor(base);
  if (!keyed || !same(keyed, keyedDescriptor(mine)) || !same(keyed, keyedDescriptor(theirs)))
    return { value: theirs, conflicts: ['Keyed document description changed'], decision: 'conflict' };
  for (const field of ['type', 'version', 'merge'])
    if (!same(base[field], mine[field]) || !same(base[field], theirs[field]))
      return { value: theirs, conflicts: ['Document format changed'], decision: 'conflict' };
  const rules = mergeRules(base);
  if (!rules) return { value: theirs, conflicts: ['Document merge description is invalid'], decision: 'conflict' };
  /** @type {Item} */
  const value = {};
  let overlapping = false, kept = false;
  for (const field of new Set([...Object.keys(base), ...Object.keys(mine), ...Object.keys(theirs)])) {
    if (Object.hasOwn(keyed, field)) {
      const list = (/** @type {Item} */ doc) => /** @type {Item[]} */ (doc[field] ?? []);
      const merged = mergeCollection(field, keyed[field], list(base), list(mine), list(theirs), ordered, reject);
      value[field] = merged.value;
      if (merged.overlap.length) overlapping = true;
      if (merged.kept) kept = true;
      continue;
    }
    const [b, m, t] = [base[field], mine[field], theirs[field]];
    let chosen;
    if (same(m, b) || same(m, t)) chosen = t;
    else if (same(t, b)) chosen = m;
    else {
      overlapping = true;
      const ruled = Object.hasOwn(rules, field) ? mergeByRule(rules[field], b, m, t, ordered) : null;
      if (ruled) chosen = ruled.value;
      else if (ordered) chosen = m;
      else { reject(field + ' · both changed'); chosen = t; }
    }
    if (chosen !== undefined) value[field] = chosen;
  }
  return { value: /** @type {Item} */ (canonical(value)), conflicts,
    decision: conflicts.length ? 'conflict' : kept ? 'kept' : overlapping ? 'fields' : 'disjoint' };
}

// Apply the change from `before` to `after` onto `doc`, item by item and field
// by field, the later edit owning shared fields. Executes an edit without the app.
/** @param {Item} doc @param {Item} before @param {Item} after */
function applyDelta(doc, before, after) {
  return mergeKeyedDocument(before, after, doc, { ordered: true });
}

// Structural commutation. Disjoint items and fields commute without executing
// anything. Shared items run both orders on the data; equal results commute.
/**
 * @param {Item} base
 * @param {Item} a
 * @param {Item} b
 * @returns {{ decision: 'disjoint' | 'commute' | 'conflict', overlap: string[], reason?: string }}
 */
export function commutation(base, a, b) {
  const keyed = keyedDescriptor(base);
  if (!keyed || !same(keyed, keyedDescriptor(a)) || !same(keyed, keyedDescriptor(b)))
    return { decision: 'conflict', overlap: [], reason: 'Keyed document description changed' };
  const da = keyedDelta(keyed, base, a), db = keyedDelta(keyed, base, b);
  /** @type {string[]} */
  const overlap = [];
  let fieldsOverlap = false;
  for (const name of Object.keys(keyed)) {
    const ta = touched(da.collections[name]), tb = touched(db.collections[name]);
    for (const [id, fields] of ta) {
      if (!tb.has(id)) continue;
      overlap.push(name + ' ' + id);
      const other = tb.get(id);
      if (!fields || !other || [...fields].some(field => other.has(field))) fieldsOverlap = true;
    }
  }
  const shared = [...da.fields].filter(field => db.fields.has(field));
  for (const field of shared) overlap.push(field);
  if (!overlap.length) return { decision: 'disjoint', overlap };
  if (!fieldsOverlap && !shared.length) return { decision: 'commute', overlap, reason: 'Different fields of the same items' };
  const ab = applyDelta(a, base, b), ba = applyDelta(b, base, a);
  if (ab.conflicts.length || ba.conflicts.length)
    return { decision: 'conflict', overlap, reason: ab.conflicts[0] ?? ba.conflicts[0] };
  // Compare without version stamps; a set field is equal in any order. Two
  // concurrent inserts at one place are ordered by the merge (shared copy
  // first), so compare the order of the original items only.
  const plain = (/** @type {Item} */ item, /** @type {CollectionSpec} */ spec) => {
    const out = JSON.parse(content(item, spec));
    if (spec.order) delete out[spec.order];
    for (const [field, key] of Object.entries(spec.sets ?? {})) if (Array.isArray(out[field]))
      out[field] = [.../** @type {(Item | null)[]} */ (out[field])].sort((x, y) => compareKeys(x?.[key], y?.[key]));
    return out;
  };
  const strip = (/** @type {Item} */ doc) => Object.fromEntries(Object.entries(doc).map(([key, value]) => {
    if (!Object.hasOwn(keyed, key)) return [key, value];
    const spec = keyed[key], original = new Set(/** @type {Item[]} */ (base[key] ?? []).map(item => item[spec.key]));
    const items = /** @type {Item[]} */ (value);
    return [key, {
      items: items.map(item => plain(item, spec)).sort((x, y) => compareKeys(x[spec.key], y[spec.key])),
      order: items.map(item => item[spec.key]).filter(id => original.has(id)),
    }];
  }));
  return same(strip(ab.value), strip(ba.value))
    ? { decision: 'commute', overlap, reason: 'Both orders give the same document' }
    : { decision: 'conflict', overlap, reason: 'Order changes the result' };
}

// Human label for one save. Lens hooks:
//   labels[collection] = { noun(item), plural(noun), name(item, doc), silent }
//   verbs = [[fields, verb], ...] first rule touching a changed field wins
//   fieldLabel(field, before, after) for document fields outside collections
/**
 * @param {Pick<Lens, 'title' | 'keyed' | 'labels' | 'verbs' | 'fieldLabel'>} lens
 * @param {Item | null | undefined} before
 * @param {Item} after
 * @returns {string}
 */
export function describeChange(lens, before, after) {
  if (!before) return 'Opened ' + lens.title.toLowerCase();
  const delta = keyedDelta(lens.keyed, before, after);
  /** @type {string[]} */
  const clauses = [];
  const quote = (/** @type {unknown} */ text) => {
    const line = String(text ?? '').trim().split('\n')[0].replace(/\s+/g, ' ');
    if (!line) return '';
    return " '" + (line.length > 28 ? line.slice(0, 27) + '…' : line) + "'";
  };
  for (const [name, spec] of Object.entries(lens.keyed)) {
    const label = lens.labels[name] ?? {};
    if (label.silent) continue;
    const noun = (/** @type {Item | undefined} */ item) => label.noun?.(item) ?? 'item';
    const plural = (/** @type {string} */ word) => label.plural?.(word) ?? word + 's';
    const itemName = (/** @type {Item | undefined} */ item, /** @type {Item} */ doc) => label.name?.(item, doc) ?? '';
    const was = index(/** @type {Item[]} */ (before[name] ?? []), spec.key), now = index(/** @type {Item[]} */ (after[name] ?? []), spec.key);
    const entry = delta.collections[name];
    /** @type {Map<unknown, string>} */
    const subjects = new Map();
    const rank = (/** @type {string} */ verb) => {
      if (['Added', 'Deleted', 'Labeled', 'Removed the label of'].includes(verb)) return -1;
      const at = lens.verbs.findIndex(([, name]) => name === verb || (verb === 'Renamed' && name === 'Edited'));
      return at < 0 ? lens.verbs.length : at;
    };
    const subject = (/** @type {unknown} */ id, /** @type {Item} */ doc) => {
      const item = (doc === before ? was : now).get(id);
      const parent = spec.parent && item?.[spec.parent];
      return parent && (now.has(parent) || was.has(parent)) ? parent : id;
    };
    const note = (/** @type {unknown} */ id, /** @type {string} */ verb) => { const held = subjects.get(id); if (held === undefined || rank(verb) < rank(held)) subjects.set(id, verb); };
    for (const id of entry.added) {
      const owner = subject(id, after);
      note(owner, owner === id ? 'Added' : was.has(owner) ? 'Labeled' : 'Added');
    }
    for (const id of entry.removed) {
      const owner = subject(id, before);
      note(owner, owner === id ? 'Deleted' : now.has(owner) ? 'Removed the label of' : 'Deleted');
    }
    const quiet = new Set(spec.quiet ?? []);
    for (const [id, fields] of entry.changed) {
      const loud = [...fields].filter(field => !quiet.has(field));
      if (!loud.length) continue;
      const owner = subject(id, after);
      const rule = lens.verbs.find(([names]) => names.some(field => loud.includes(field)));
      const verb = rule?.[1] ?? 'Edited';
      note(owner, owner === id ? verb : verb === 'Edited' ? 'Renamed' : verb);
    }
    /** @type {Map<string, { noun: string, name: unknown }[]>} */
    const groups = new Map();
    for (const [id, verb] of subjects) {
      const item = now.get(id) ?? was.get(id);
      const doc = now.has(id) ? after : before;
      if (!groups.has(verb)) groups.set(verb, []);
      /** @type {{ noun: string, name: unknown }[]} */ (groups.get(verb)).push({ noun: noun(item), name: itemName(item, doc) });
    }
    const first = (/** @type {string} */ verb) => ['Added', 'Deleted'].includes(verb) ? 0 : 1;
    for (const [verb, items] of [...groups].sort((x, y) => first(x[0]) - first(y[0]))) {
      if (items.length === 1) clauses.push(verb + ' ' + items[0].noun + quote(items[0].name));
      else {
        const nouns = new Set(items.map(item => item.noun));
        clauses.push(verb + ' ' + items.length + ' ' + (nouns.size === 1 ? plural(items[0].noun) : label.many ?? 'items'));
      }
    }
  }
  for (const field of [...delta.fields].sort()) {
    const text = lens.fieldLabel?.(field, before[field], after[field]);
    if (text !== null) clauses.push(text || 'Changed ' + field);
  }
  if (!clauses.length) return 'No changes';
  const shown = clauses.slice(0, 3).map((clause, i) => i ? clause[0].toLowerCase() + clause.slice(1) : clause);
  const text = shown.join(', ') + (clauses.length > 3 ? ', …' : '');
  return text.length > 100 ? text.slice(0, 99) + '…' : text;
}

// App side: join the Desktop bridge. The adapter is
//   { load(doc), serialize() -> scene, subscribe(onChange(fingerprint?)) }
// waitForGesture(progress) returns a promise during an edit, or null when idle.
// The Desktop serializes restores and saves edits made during the wait.
// `serialize` may return live objects; the lens copies and canonicalises them.
/**
 * @template {object} Scene
 * @param {Readonly<Lens<Scene>>} lens
 * @param {LensApp} app
 * @param {DesktopBridge | null | undefined} [bridge]
 * @returns {{ describe: () => string, current: () => Item } | null} Null without a bridge.
 */
export function connectLens(lens, app, bridge = /** @type {{ chronologDesktop?: DesktopBridge }} */ (/** @type {unknown} */ (globalThis)).chronologDesktop) {
  if (!bridge) return null;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  /** @type {Item | null} */
  let last = null;
  let label = '';
  /** @type {unknown} */
  let seen;
  let settling = false;
  const read = () => lens.document(JSON.parse(JSON.stringify(app.serialize())));
  let initial = app.waitForGesture ? read() : null;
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
    label: () => label || lens.title,
    describe: () => ({ summary: label, scope: lens.scope }),
    observe: () => canonicalText(read()),
    save() {
      const doc = read();
      label = describeChange(lens, last, doc);
      initial = null;
      last = doc;
      return encoder.encode(canonicalText(doc));
    },
    /** @param {Uint8Array} bytes @param {unknown} [progress] */
    async restore(bytes, progress) {
      const doc = lens.parse(decoder.decode(bytes));
      const pending = app.waitForGesture?.(progress);
      let scene = doc;
      if (pending) {
        // `initial` was read above: the app has `waitForGesture`
        const base = /** @type {Item} */ (last ?? initial);
        await pending;
        scene = applyDelta(doc, base, read()).value;
      }
      const localChanges = pending && !same(scene, doc);
      settling = true;
      initial = null;
      // A checkpoint is a canonical scene
      last = lens.document(/** @type {Scene} */ (/** @type {unknown} */ (doc)));
      label = '';
      await app.load(scene);
      if (localChanges) return { localChanges: true };
    },
  });
  return { describe: () => label, current: read };
}
