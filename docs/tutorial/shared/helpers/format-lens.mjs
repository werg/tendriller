// Format lenses: a famous app's save format joins the Desktop history, merge and
// labels without app-specific page code. A lens names the keyed collections in
// a document. The checkpoint carries that description, so the page merges any
// lens document through gui-reconcile and the app only supplies:
//   app = { load(doc), serialize() -> doc, subscribe(onChange) }
// Pure and dependency-free: the page bundles it with gui-reconcile and each
// sandboxed app bundles it with its adapter.

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identity = value => typeof value === 'string' ? value.length > 0 && value.length <= 256 : Number.isSafeInteger(value);
const conflictLimit = 12;

// Stable key order, no undefined members. Arrays keep their order.
export function canonical(value, depth = 0) {
  if (depth > 64) throw Error('Document is too deep.');
  if (Array.isArray(value)) return value.map(item => item === undefined ? null : canonical(item, depth + 1));
  if (!record(value)) {
    if (typeof value === 'number' && !Number.isFinite(value)) return null;
    return value;
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined && typeof value[key] !== 'function') out[key] = canonical(value[key], depth + 1);
  }
  return out;
}
export const canonicalText = value => JSON.stringify(canonical(value));
const spelling = value => JSON.stringify(canonical(value));
const same = (a, b) => a === b || spelling(a) === spelling(b);

function hash32(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 1);
}

// Fractional order keys, base 62, as in the fractional-indexing package
// (David Greenspan's algorithm, CC0) that Excalidraw uses for `index`.
const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const SMALLEST = 'A' + '0'.repeat(26);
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
function integerLength(head) {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 97 + 2;
  if (head >= 'A' && head <= 'Z') return 90 - head.charCodeAt(0) + 2;
  throw Error('Invalid order key.');
}
function integerPart(key) {
  const length = integerLength(key[0]);
  if (length > key.length) throw Error('Invalid order key.');
  return key.slice(0, length);
}
export function validOrderKey(key) {
  if (typeof key !== 'string' || !key || key === SMALLEST || /[^0-9A-Za-z]/.test(key)) return false;
  try {
    const head = integerPart(key);
    return !key.slice(head.length).endsWith('0');
  } catch { return false; }
}
function step(integer, up) {
  const [head, ...digits] = integer.split('');
  let carry = true;
  for (let i = digits.length - 1; carry && i >= 0; i--) {
    const d = DIGITS.indexOf(digits[i]) + (up ? 1 : -1);
    if (d === DIGITS.length) digits[i] = '0';
    else if (d === -1) digits[i] = DIGITS.at(-1);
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
  if (next < 'Z') digits.push(DIGITS.at(-1)); else digits.pop();
  return next + digits.join('');
}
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

// The description stored in the document. Only JSON, so the page can merge
// without app code and every peer reads the same rules from the checkpoint.
function describeCollections(collections) {
  const keyed = {};
  for (const [name, spec] of Object.entries(collections)) {
    if (!identity(name) || !spec || typeof spec.key !== 'string') throw Error('Invalid keyed collection ' + name);
    keyed[name] = canonical({
      key: spec.key,
      order: spec.order ?? undefined,
      sorted: spec.sorted ? true : undefined,
      bookkeeping: spec.bookkeeping?.length ? [...spec.bookkeeping] : undefined,
      sets: spec.sets && Object.keys(spec.sets).length ? {...spec.sets} : undefined,
      parent: spec.parent ?? undefined,
      quiet: spec.quiet?.length ? [...spec.quiet] : undefined,
    });
  }
  return keyed;
}

export function keyedDescriptor(doc) {
  if (!record(doc) || !record(doc.keyed)) return null;
  const names = Object.keys(doc.keyed);
  if (!names.length || names.length > 16) return null;
  for (const name of names) {
    const spec = doc.keyed[name];
    if (!record(spec) || typeof spec.key !== 'string' || name === 'keyed' ||
        (spec.order !== undefined && typeof spec.order !== 'string') ||
        (spec.bookkeeping !== undefined && !(Array.isArray(spec.bookkeeping) && spec.bookkeeping.every(f => typeof f === 'string'))) ||
        (spec.quiet !== undefined && !(Array.isArray(spec.quiet) && spec.quiet.every(f => typeof f === 'string'))) ||
        (spec.sets !== undefined && !(record(spec.sets) && Object.values(spec.sets).every(f => typeof f === 'string'))) ||
        (spec.parent !== undefined && typeof spec.parent !== 'string') ||
        (doc[name] !== undefined && !Array.isArray(doc[name]))) return null;
  }
  return doc.keyed;
}

export function defineLens({ type, version = 1, collections, persist = doc => doc, labels = {}, verbs = [],
  fieldLabel, title = 'Document', scope = title }) {
  if (typeof type !== 'string' || !type) throw Error('A lens needs a document type.');
  const keyed = describeCollections(collections);
  // Canonical document: stable key order, volatile state removed by `persist`,
  // and each collection in its declared order.
  function document(scene) {
    const body = canonical(persist(scene));
    if (!record(body)) throw Error('A lens document is an object.');
    const doc = {...body, type, version, keyed};
    for (const [name, spec] of Object.entries(keyed)) {
      const items = doc[name] ?? [];
      if (!Array.isArray(items)) throw Error('Expected a list of ' + name);
      if (spec.order || spec.sorted) {
        const at = spec.order ?? spec.key;
        doc[name] = [...items].sort((a, b) => compareKeys(a[at], b[at]) || compareKeys(a[spec.key], b[spec.key]));
      } else doc[name] = items;
    }
    return canonical(doc);
  }
  function parse(text) {
    const doc = typeof text === 'string' ? JSON.parse(text) : text;
    if (!record(doc) || doc.type !== type || doc.version !== version || !same(doc.keyed, keyed))
      throw Error('This is not a ' + title.toLowerCase() + ' checkpoint.');
    for (const name of Object.keys(keyed)) {
      const spec = keyed[name];
      const items = doc[name] ?? [];
      if (!Array.isArray(items) || new Set(items.map(item => item?.[spec.key])).size !== items.length ||
          !items.every(item => record(item) && identity(item[spec.key])))
        throw Error('Invalid ' + name + ' in the checkpoint.');
    }
    return doc;
  }
  return Object.freeze({ type, version, keyed, labels, verbs, fieldLabel, title, scope, document, parse });
}

function compareKeys(a, b) {
  if (a === b) return 0;
  if (a === undefined || a === null) return 1;
  if (b === undefined || b === null) return -1;
  return typeof a === typeof b ? (a < b ? -1 : 1) : (typeof a < typeof b ? -1 : 1);
}

// Content compare: bookkeeping (version stamps, timestamps) never makes an edit.
function content(item, spec) {
  if (!spec.bookkeeping?.length) return spelling(item);
  const copy = {...item};
  for (const field of spec.bookkeeping) delete copy[field];
  return spelling(copy);
}
const index = (items, key) => new Map(items.map(item => [item[key], item]));

function changedFields(before, after, spec) {
  const fields = new Set();
  const skip = new Set(spec.bookkeeping ?? []);
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!skip.has(field) && !same(before[field], after[field])) fields.add(field);
  }
  return fields;
}

// Per collection: added, removed and changed ids with their changed fields.
export function keyedDelta(keyed, before, after) {
  const delta = {};
  for (const [name, spec] of Object.entries(keyed)) {
    const a = index(before?.[name] ?? [], spec.key), b = index(after?.[name] ?? [], spec.key);
    const entry = { added: [], removed: [], changed: new Map() };
    for (const [id, item] of b) {
      if (!a.has(id)) entry.added.push(id);
      else if (content(a.get(id), spec) !== content(item, spec)) entry.changed.set(id, changedFields(a.get(id), item, spec));
    }
    for (const id of a.keys()) if (!b.has(id)) entry.removed.push(id);
    delta[name] = entry;
  }
  const fields = new Set();
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    if (!Object.hasOwn(keyed, key) && key !== 'keyed' && !same(before?.[key], after?.[key])) fields.add(key);
  }
  return { collections: delta, fields };
}

function touched(entry) {
  const ids = new Map();
  for (const id of entry.added) ids.set(id, null);
  for (const id of entry.removed) ids.set(id, null);
  for (const [id, fields] of entry.changed) ids.set(id, fields);
  return ids;
}

function setMerge(base, mine, theirs, key) {
  const list = value => Array.isArray(value) ? value : [];
  const id = item => record(item) && key ? item[key] : spelling(item);
  const before = new Set(list(base).map(id)), mineIds = new Set(list(mine).map(id));
  const out = list(theirs).filter(item => before.has(id(item)) ? mineIds.has(id(item)) : true);
  const present = new Set(out.map(id));
  for (const item of list(mine)) if (!before.has(id(item)) && !present.has(id(item))) { out.push(item); present.add(id(item)); }
  if (out.length) return out;
  return Array.isArray(theirs) ? theirs.filter(() => false) : theirs === null || theirs === undefined ? theirs : [];
}

function mergeItem(b, m, t, spec, ordered, at, reject) {
  const skip = new Set(spec.bookkeeping ?? []);
  const sets = spec.sets ?? {};
  const out = {};
  let clean = true;
  for (const field of new Set([...Object.keys(b), ...Object.keys(m), ...Object.keys(t)])) {
    if (skip.has(field)) continue;
    const [bv, mv, tv] = [b[field], m[field], t[field]];
    let value;
    if (same(mv, bv) || same(mv, tv)) value = tv;
    else if (same(tv, bv)) value = mv;
    else if (Object.hasOwn(sets, field)) value = setMerge(bv, mv, tv, sets[field]);
    else if (ordered) value = mv;
    else { clean = false; reject(at + ' · both changed ' + field); value = tv; }
    if (value !== undefined) out[field] = value;
  }
  return clean ? out : null;
}

// Keep exact items when the result equals a side. A new combination gets the
// next version stamp so version-ordered consumers see a fresh edit.
function stamp(result, sides, spec) {
  const [b, m, t] = sides;
  const text = content(result, spec);
  if (t && content(t, spec) === text) return t;
  if (m && content(m, spec) === text && (!t || !(Number(t.version) > Number(m.version)))) return m;
  const bookkeeping = spec.bookkeeping ?? [];
  const out = {...result};
  for (const field of bookkeeping) {
    const values = sides.map(side => side?.[field]).filter(value => typeof value === 'number');
    if (!values.length) continue;
    if (/nonce/i.test(field)) out[field] = hash32(text);
    else if (field === 'version') out[field] = Math.max(...values) + 1;
    else out[field] = Math.max(...values);
  }
  return out;
}

function mergeCollection(name, spec, bases, mines, theirs, ordered, reject) {
  const key = spec.key;
  for (const [label, list] of [['original', bases], ['your', mines], ['shared', theirs]]) {
    if (!Array.isArray(list) || !list.every(item => record(item) && identity(item[key])) ||
        new Set(list.map(item => item[key])).size !== list.length) {
      reject(name + ' · ' + label + ' items have no unique ' + key);
      return { value: theirs, overlap: [] };
    }
  }
  const B = index(bases, key), M = index(mines, key), T = index(theirs, key);
  const result = new Map(), overlap = [];
  const ids = [...theirs.map(item => item[key]), ...mines.map(item => item[key]).filter(id => !T.has(id)),
    ...bases.map(item => item[key]).filter(id => !T.has(id) && !M.has(id))];
  for (const id of ids) {
    const b = B.get(id), m = M.get(id), t = T.get(id);
    const at = name + ' ' + id;
    const edited = side => side && b && content(side, spec) !== content(b, spec);
    // A new order key alone (a reorder, or a merge moving an insert) never
    // keeps a deleted item alive.
    const kept = side => edited(side) && (!spec.order ||
      content({...side, [spec.order]: null}, spec) !== content({...b, [spec.order]: null}, spec));
    if (b) {
      if (!m && !t) continue;
      if (!m) {
        if (kept(t) && !ordered) { overlap.push(id); reject(at + ' · deleted here, edited in the shared copy'); result.set(id, t); }
        else if (kept(t)) overlap.push(id);
        continue;
      }
      if (!t) {
        if (kept(m)) { overlap.push(id); reject(at + ' · edited here, deleted in the shared copy'); }
        continue;
      }
      if (!edited(m)) { result.set(id, t); continue; }
      if (!edited(t) || content(m, spec) === content(t, spec)) { result.set(id, stamp(m, [b, m, t], spec)); continue; }
      overlap.push(id);
      const merged = mergeItem(b, m, t, spec, ordered, at, reject);
      result.set(id, merged ? stamp(merged, [b, m, t], spec) : t);
    } else if (m && t) {
      if (content(m, spec) !== content(t, spec)) { overlap.push(id); reject(at + ' · added twice with different content'); }
      result.set(id, t);
    } else result.set(id, m ?? t);
  }
  let value;
  if (spec.order) value = orderByKey([...result.values()], spec, T);
  else if (spec.sorted) value = [...result.values()].sort((a, b) => compareKeys(a[key], b[key]));
  else value = orderByAnchor(result, bases, mines, theirs, key, ordered, name, reject);
  return { value, overlap };
}

// Sort by fractional key. Equal or invalid keys (two peers inserting at the
// same place) get a fresh key between their neighbours, shared copy first.
function orderByKey(items, spec, T) {
  const at = spec.order, key = spec.key;
  const valid = item => validOrderKey(item[at]);
  const sorted = items.filter(valid).sort((a, b) => compareKeys(a[at], b[at]) ||
    (T.get(a[key]) === a ? 0 : 1) - (T.get(b[key]) === b ? 0 : 1) || compareKeys(a[key], b[key]));
  const unordered = items.filter(item => !valid(item));
  const out = [];
  let previous = null;
  for (let i = 0; i < sorted.length; i++) {
    let item = sorted[i];
    if (previous !== null && item[at] <= previous) {
      const next = sorted.slice(i + 1).map(entry => entry[at]).find(value => value > previous) ?? null;
      item = stamp({...item, [at]: orderKeyBetween(previous, next)}, [item], spec);
    }
    out.push(item);
    previous = item[at];
  }
  for (const item of unordered) {
    const fresh = {...item, [at]: orderKeyBetween(previous, null)};
    out.push(stamp(fresh, [item], spec));
    previous = fresh[at];
  }
  return out;
}

// No order key: keep the shared order, adopt a one-sided reorder, and insert
// each new item after its nearest surviving predecessor.
function orderByAnchor(result, bases, mines, theirs, key, ordered, name, reject) {
  const sequence = list => list.map(item => item[key]).filter(id => bases.some(b => b[key] === id) && result.has(id));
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
  return order.map(id => result.get(id));
}

// Three-way merge of a lens document. Returns {value, conflicts, decision}:
// decision 'disjoint' when the two edits touch different items and fields,
// 'fields' when they share items but not fields, 'conflict' otherwise.
export function mergeKeyedDocument(base, mine, theirs, { ordered = false } = {}) {
  const conflicts = [];
  const reject = reason => { if (conflicts.length < conflictLimit) conflicts.push(reason); };
  const keyed = keyedDescriptor(base);
  if (!keyed || !same(keyed, keyedDescriptor(mine)) || !same(keyed, keyedDescriptor(theirs)))
    return { value: theirs, conflicts: ['Keyed document description changed'], decision: 'conflict' };
  for (const field of ['type', 'version'])
    if (!same(base[field], mine[field]) || !same(base[field], theirs[field]))
      return { value: theirs, conflicts: ['Document format changed'], decision: 'conflict' };
  const value = {};
  let overlapping = false;
  for (const field of new Set([...Object.keys(base), ...Object.keys(mine), ...Object.keys(theirs)])) {
    if (Object.hasOwn(keyed, field)) {
      const merged = mergeCollection(field, keyed[field], base[field] ?? [], mine[field] ?? [], theirs[field] ?? [], ordered, reject);
      value[field] = merged.value;
      if (merged.overlap.length) overlapping = true;
      continue;
    }
    const [b, m, t] = [base[field], mine[field], theirs[field]];
    let chosen;
    if (same(m, b) || same(m, t)) chosen = t;
    else if (same(t, b)) chosen = m;
    else if (ordered) { chosen = m; overlapping = true; }
    else { reject(field + ' · both changed'); chosen = t; overlapping = true; }
    if (chosen !== undefined) value[field] = chosen;
  }
  return { value: canonical(value), conflicts,
    decision: conflicts.length ? 'conflict' : overlapping ? 'fields' : 'disjoint' };
}

// Apply the change from `before` to `after` onto `doc`, item by item and field
// by field, the later edit owning shared fields. Executes an edit without the app.
function applyDelta(doc, before, after) {
  return mergeKeyedDocument(before, after, doc, { ordered: true });
}

// Structural commutation. Disjoint items and fields commute without executing
// anything. Shared items run both orders on the data; equal results commute.
export function commutation(base, a, b) {
  const keyed = keyedDescriptor(base);
  if (!keyed || !same(keyed, keyedDescriptor(a)) || !same(keyed, keyedDescriptor(b)))
    return { decision: 'conflict', overlap: [], reason: 'Keyed document description changed' };
  const da = keyedDelta(keyed, base, a), db = keyedDelta(keyed, base, b);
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
  const plain = (item, spec) => {
    const out = JSON.parse(content(item, spec));
    if (spec.order) delete out[spec.order];
    for (const [field, key] of Object.entries(spec.sets ?? {})) if (Array.isArray(out[field]))
      out[field] = [...out[field]].sort((x, y) => compareKeys(x?.[key], y?.[key]));
    return out;
  };
  const strip = doc => Object.fromEntries(Object.entries(doc).map(([key, value]) => {
    if (!Object.hasOwn(keyed, key)) return [key, value];
    const spec = keyed[key], original = new Set((base[key] ?? []).map(item => item[spec.key]));
    return [key, {
      items: value.map(item => plain(item, spec)).sort((x, y) => compareKeys(x[spec.key], y[spec.key])),
      order: value.map(item => item[spec.key]).filter(id => original.has(id)),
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
export function describeChange(lens, before, after) {
  if (!before) return 'Opened ' + lens.title.toLowerCase();
  const delta = keyedDelta(lens.keyed, before, after);
  const clauses = [];
  const quote = text => {
    const line = String(text ?? '').trim().split('\n')[0].replace(/\s+/g, ' ');
    if (!line) return '';
    return " '" + (line.length > 28 ? line.slice(0, 27) + '…' : line) + "'";
  };
  for (const [name, spec] of Object.entries(lens.keyed)) {
    const label = lens.labels[name] ?? {};
    if (label.silent) continue;
    const noun = item => label.noun?.(item) ?? 'item';
    const plural = word => label.plural?.(word) ?? word + 's';
    const itemName = (item, doc) => label.name?.(item, doc) ?? '';
    const was = index(before[name] ?? [], spec.key), now = index(after[name] ?? [], spec.key);
    const entry = delta.collections[name];
    const subjects = new Map();
    const rank = verb => {
      if (['Added', 'Deleted', 'Labeled', 'Removed the label of'].includes(verb)) return -1;
      const at = lens.verbs.findIndex(([, name]) => name === verb || (verb === 'Renamed' && name === 'Edited'));
      return at < 0 ? lens.verbs.length : at;
    };
    const subject = (id, doc) => {
      const item = (doc === before ? was : now).get(id);
      const parent = spec.parent && item?.[spec.parent];
      return parent && (now.has(parent) || was.has(parent)) ? parent : id;
    };
    const note = (id, verb) => { if (!subjects.has(id) || rank(verb) < rank(subjects.get(id))) subjects.set(id, verb); };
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
    const groups = new Map();
    for (const [id, verb] of subjects) {
      const item = now.get(id) ?? was.get(id);
      const doc = now.has(id) ? after : before;
      if (!groups.has(verb)) groups.set(verb, []);
      groups.get(verb).push({ noun: noun(item), name: itemName(item, doc) });
    }
    const first = verb => ['Added', 'Deleted'].includes(verb) ? 0 : 1;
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
export function connectLens(lens, app, bridge = globalThis.chronologDesktop) {
  if (!bridge) return null;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let last = null, label = '', seen, settling = false;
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
    async restore(bytes, progress) {
      const doc = lens.parse(decoder.decode(bytes));
      const pending = app.waitForGesture?.(progress);
      let scene = doc;
      if (pending) {
        const base = last ?? initial;
        await pending;
        scene = applyDelta(doc, base, read()).value;
      }
      const localChanges = pending && !same(scene, doc);
      settling = true;
      initial = null;
      last = lens.document(doc);
      label = '';
      await app.load(scene);
      if (localChanges) return { localChanges: true };
    },
  });
  return { describe: () => label, current: read };
}
