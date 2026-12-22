
import { keyedDescriptor, mergeKeyedDocument } from './format-lens.mjs';

/** @typedef {import('./format-lens.mjs').Item} Item */
/** How a PNG's pixels are read and written back; a page's canvas unless a caller gives its own.
 * @typedef {{ decode(url: string, width: number, height: number): Promise<Uint8ClampedArray>, encode(pixels: Uint8ClampedArray, width: number, height: number): Promise<string> }} PngCodec */
/** A checkpoint's bytes as merging reads them: a JSON document, or a PNG, its data URL or plain text as a string. @typedef {{ format: 'json', value: object } | { format: 'png' | 'png-uri' | 'text', value: string }} Parsed */
/** @typedef {{ bytes?: Uint8Array, conflicts: string[], decision?: 'disjoint' | 'fields' | 'kept' | 'conflict' }} Reconciled the merged checkpoint, or why there is none */

const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();
const pngPrefix = 'data:image/png;base64,';
const limit = 32 * 1024 * 1024;
const rasterLimit = 1024;
const token = /^(?:[a-z\d+/_-]{256,}={0,2}|(?:[0-9a-f]{2}){16,})$/i;
const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const own = (/** @type {object} */ value, /** @type {PropertyKey} */ key) => Object.hasOwn(value,key);
/** @returns {value is Record<string, unknown>} */
const record = (/** @type {unknown} */ value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const structured = /** @type {(value: unknown) => value is Record<string, unknown>} arrays are read by their indexes too */ (value => record(value) || Array.isArray(value));
const spelling = (/** @type {unknown} */ value) => JSON.stringify(value);
const same = (/** @type {unknown} */ a, /** @type {unknown} */ b) => a === b || (structured(a) && structured(b) && spelling(a) === spelling(b));
const uri = /** @type {(value: unknown) => value is `data:image/png;base64,${string}`} */ (value => typeof value === 'string' && value.startsWith(pngPrefix));
const geometry = new Set(['width','height','frameCount','layerCount','layout','hiddenFrames']);
const schema = new Set(['version','schemaVersion','modelVersion']);
const identity = ['id','path','key','address'];

function pngShape(/** @type {Uint8Array} */ bytes) {
  const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if (bytes.length < 24 || bytes.length > 8 * 1024 * 1024 || view.getUint32(0) !== 0x89504e47 ||
      view.getUint32(4) !== 0x0d0a1a0a || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return null;
  const width = view.getUint32(16), height = view.getUint32(20);
  return width >= 1 && height >= 1 && width <= rasterLimit && height <= rasterLimit ? {width,height} : null;
}

function pngBytes(/** @type {string} */ url) {
  if (!uri(url) || url.length > 12 * 1024 * 1024) throw Error('Unsupported PNG data.');
  const base64 = url.slice(pngPrefix.length);
  return Uint8Array.fromBase64 ? Uint8Array.fromBase64(base64) : Uint8Array.from(atob(base64),char => char.charCodeAt(0));
}

function pngUrl(/** @type {Uint8Array} */ bytes) {
  if (bytes.toBase64) return pngPrefix + bytes.toBase64();
  const parts = /** @type {string[]} */ ([]);
  for (let i=0;i<bytes.length;i+=0x4000) parts.push(String.fromCharCode(...bytes.subarray(i,i+0x4000)));
  return pngPrefix + btoa(parts.join(''));
}

/** @param {unknown} bytes @returns {Parsed | null} */
function parse(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > limit) return null;
  if (pngShape(bytes)) return {format:'png',value:pngUrl(bytes)};
  const text = decoder.decode(bytes);
  if (control.test(text)) return null;
  if (uri(text)) return pngShape(pngBytes(text)) ? {format:'png-uri',value:text} : null;
  if (text.startsWith('data:') || token.test(text.trim())) return null;
  if (/^\s*[{[]/.test(text)) {
    const value = JSON.parse(text);
    return structured(value) ? {format:'json',value} : null;
  }
  return {format:'text',value:text};
}

export function guiCheckpointFormat(/** @type {unknown} */ bytes) {
  try { return parse(bytes)?.format ?? null; }
  catch { return null; }
}

export function guiSameProject(/** @type {BufferSource} */ before, /** @type {BufferSource} */ after) {
  /** @param {unknown} a @param {unknown} b @returns {boolean} */
  function same(a,b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b,key)
      && same(/** @type {Record<string, unknown>} */ (a)[key], /** @type {Record<string, unknown>} */ (b)[key]));
  }
  try { return same(JSON.parse(decoder.decode(before)),JSON.parse(decoder.decode(after))); }
  catch { return false; }
}

/** @typedef {{ id: string, path?: string }} RecoveryPoint a saved point, by its id and the file it saved */
/**
 * A window recovered on this device: its points, and the task that would share it again.
 * @template {RecoveryPoint} Point
 * @typedef {{ build?: string | null, app?: string, entries: readonly Point[], recovery?: { window?: string, task?: { scope?: string, basis?: { build?: string | null, point?: string }, intent?: { route?: string } } } }} RecoveredWindow
 */
/**
 * The shared window it came from.
 * @template {RecoveryPoint} Point
 * @typedef {{ id: string, build?: string | null, app?: string, entries: readonly Point[] }} SharedWindowRecord
 */

/**
 * @template {RecoveryPoint} Mine
 * @template {RecoveryPoint} Theirs
 * @param {RecoveredWindow<Mine>} recovered
 * @param {SharedWindowRecord<Theirs>} shared
 * @param {string} page
 */
export function guiRecoveryBasis(recovered, shared, page) {
  const { window, task } = recovered.recovery || /** @type {Partial<NonNullable<typeof recovered.recovery>>} */ ({});
  if (window !== shared.id || task?.scope !== page || task.basis?.build !== shared.build ||
      recovered.build !== shared.build || recovered.app !== shared.app)
    throw Error('The recovery needs its original shared application and build.');
  const base = shared.entries.find(point => point.id === task.basis?.point);
  const head = shared.entries.at(-1), mine = recovered.entries.at(-1);
  if (!base || !head || !mine || base.path !== head.path || mine.path !== head.path || task.intent?.route !== mine.path)
    throw Error('The original shared checkpoint is unavailable. The recovered copy is still available in Apps.');
  return { base, head, mine };
}

function splice(/** @type {string} */ base, /** @type {string} */ text) {
  let start = 0, end = 0;
  const limit = Math.min(base.length, text.length);
  while (start < limit && base[start] === text[start]) start++;
  while (end < limit - start && base[base.length - 1 - end] === text[text.length - 1 - end]) end++;
  return { start, end: base.length - end, text: text.slice(start, text.length - end) };
}

export function mergeGuiText(/** @type {string} */ base, /** @type {string} */ mine, /** @type {string} */ theirs, ordered=false) {
  if (mine === base || mine === theirs) return { value: theirs, conflict: false };
  if (theirs === base) return { value: mine, conflict: false };
  const spans = [splice(base, mine), splice(base, theirs)].sort((a, b) => a.start - b.start);
  const [first, second] = spans;
  // Same range, same anchor. Keep both insertions in log order. For a
  // replacement, the later edit owns only that range.
  if(ordered && first.start===second.start && first.end===second.end) {
    const prefix=first.start===first.end ? second.text : '';
    return {value:base.slice(0,first.start)+prefix+first.text+base.slice(first.end),conflict:false};
  }
  if (first.end > second.start || first.start === second.start ||
      (first.end === second.start && second.start === second.end))
    return { value: theirs, conflict: true };
  return { value: base.slice(0, first.start) + first.text + base.slice(first.end, second.start) +
    second.text + base.slice(second.end), conflict: false };
}

/**
 * @param {Uint8ClampedArray} base
 * @param {Uint8ClampedArray} mine
 * @param {Uint8ClampedArray} theirs
 * @param {boolean} [ordered]
 * @returns {{ value: Uint8ClampedArray<ArrayBuffer>, conflicts: number }}
 */
export function mergeGuiPixels(base, mine, theirs, ordered=false) {
  if (!(base instanceof Uint8ClampedArray) || !(mine instanceof Uint8ClampedArray) ||
      !(theirs instanceof Uint8ClampedArray) || base.length !== mine.length || base.length !== theirs.length ||
      !base.length || base.length % 4) throw Error('Incompatible pixel buffers.');
  const value = new Uint8ClampedArray(theirs);
  const same = (/** @type {Uint8ClampedArray} */ a, /** @type {Uint8ClampedArray} */ b, /** @type {number} */ i) => a[i] === b[i] && a[i+1] === b[i+1] && a[i+2] === b[i+2] && a[i+3] === b[i+3];
  let conflicts = 0;
  for (let i = 0; i < base.length; i += 4) {
    if (same(base, mine, i) || same(mine, theirs, i)) continue;
    if (ordered || same(base, theirs, i)) value.set(mine.subarray(i, i + 4), i);
    else conflicts++;
  }
  return { value, conflicts };
}

function surface(/** @type {number} */ width, /** @type {number} */ height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
  if (!context) throw Error('Canvas is unavailable.');
  return { canvas, context };
}

/** @type {PngCodec} */
export const guiPng = {
  async decode(url, width, height) {
    const png = pngBytes(url);
    const shape = pngShape(png);
    if (!shape || shape.width !== width || shape.height !== height) throw Error('Unexpected image dimensions.');
    const bitmap = await createImageBitmap(new Blob([png], { type:'image/png' }), { colorSpaceConversion:'none' });
    try {
      const { context } = surface(width, height);
      context.drawImage(bitmap, 0, 0);
      const pixels = context.getImageData(0, 0, width, height).data;
      for (let i = 3; i < pixels.length; i += 4) {
        if (pixels[i] !== 0 && pixels[i] !== 255) throw Error('Semi-transparent pixels require an independent fork.');
      }
      return pixels;
    } finally { bitmap.close(); }
  },
  async encode(pixels, width, height) {
    const { canvas, context } = surface(width, height);
    context.putImageData(new ImageData(/** @type {Uint8ClampedArray<ArrayBuffer>} never shared memory */ (pixels), width, height), 0, 0);
    return canvas.toDataURL('image/png');
  },
};

/** @param {unknown} value @returns {Record<string, unknown> | null} a JSON document kept as a string */
function embedded(value) {
  if (typeof value !== 'string' || !/^\s*[{[]/.test(value)) return null;
  try {
    const data = JSON.parse(value);
    return structured(data) ? data : null;
  } catch { return null; }
}

/** @param {unknown} value @returns {boolean} */
function includesRaster(value, depth = 0) {
  if (depth > 48) return false;
  if (uri(value)) return true;
  const tree = embedded(value) ?? value;
  return structured(tree) && Object.values(tree).some(item => includesRaster(item,depth+1));
}

/**
 * @param {Uint8Array} before
 * @param {Uint8Array} after
 * @param {{ pixels?: Pick<PngCodec, 'decode'> }} [options]
 */
export async function guiSameCheckpoint(before, after, { pixels = guiPng } = {}) {
  /** @param {unknown} a @param {unknown} b @param {number} depth @returns {Promise<boolean>} */
  async function equal(a,b,depth) {
    if (depth > 48) return false;
    if (a === b) return true;
    if (uri(a) && uri(b)) {
      const shape = pngShape(pngBytes(a)), other = pngShape(pngBytes(b));
      if (!shape || !other || shape.width !== other.width || shape.height !== other.height) return false;
      const [x,y] = await Promise.all([a,b].map(url => pixels.decode(url,shape.width,shape.height)));
      return x.length === shape.width * shape.height * 4 && x.length === y.length && x.every((byte,i) => byte === y[i]);
    }
    const aw = embedded(a), bw = embedded(b);
    if ((aw === null) !== (bw === null)) return false;
    const av = aw ?? a, bv = bw ?? b;
    if (!structured(av) || !structured(bv) || Array.isArray(av) !== Array.isArray(bv)) return false;
    const keys = Object.keys(av);
    if (keys.length !== Object.keys(bv).length) return false;
    for (const key of keys) if (!own(bv,key) || !await equal(av[key],bv[key],depth+1)) return false;
    return true;
  }
  try {
    const a = parse(before), b = parse(after);
    return !!a && a.format === b?.format && await equal(a.value,b.value,0);
  } catch { return false; }
}

function location(/** @type {string} */ path, /** @type {string | number} */ key) {
  return path + '/' + String(key).replaceAll('~','~0').replaceAll('/','~1');
}

/**
 * @param {string} base
 * @param {string} mine
 * @param {string} theirs
 * @param {PngCodec} codec
 * @param {boolean} ordered
 * @returns {Promise<{ value: string, conflict?: undefined } | { conflict: string, value?: undefined }>}
 */
async function mergePng(base, mine, theirs, codec, ordered) {
  const shapes = [base,mine,theirs].map(url => pngShape(pngBytes(url)));
  const shape = shapes[0];
  if (!shape || !shapes.every(item => item && item.width === shape.width && item.height === shape.height))
    return {conflict:'Raster dimensions changed'};
  if (mine === base || mine === theirs) return {value:theirs};
  if (theirs === base) return {value:mine};
  const {width,height} = shape;
  const planes = await Promise.all([base,mine,theirs].map(url => codec.decode(url,width,height)));
  if (planes.some(plane => plane.length !== width * height * 4)) return {conflict:'Invalid raster data'};
  const pixels = mergeGuiPixels(planes[0],planes[1],planes[2],ordered);
  if (pixels.conflicts) return {conflict:`${pixels.conflicts} overlapping ${pixels.conflicts === 1 ? 'pixel' : 'pixels'}`};
  const value = await codec.encode(pixels.value,width,height);
  const output = pngShape(pngBytes(value));
  return output?.width === width && output.height === height ? {value} : {conflict:'Invalid encoded raster'};
}

/**
 * @param {object} base
 * @param {object} mine
 * @param {object} theirs
 * @param {PngCodec} codec
 * @param {boolean} ordered
 * @returns {Promise<{ value?: unknown, conflicts: string[] }>}
 */
async function mergeStructure(base, mine, theirs, codec, ordered) {
  const { mergeFields } = await import('./operation.mjs');
  const conflicts = /** @type {string[]} */ ([]);
  const reject = (/** @type {string} */ path, /** @type {string} */ reason, /** @type {unknown} */ value) => {
    if (conflicts.length < 12) conflicts.push(path ? `${path} · ${reason}` : reason);
    return value;
  };
  const notText = (/** @type {string} */ value) => value.startsWith('data:') || control.test(value) || token.test(value.trim());
  /** @param {unknown} b @param {unknown} m @param {unknown} t @param {string} path @param {number} depth @returns {Promise<unknown>} */
  async function visit(b,m,t,path,depth) {
    if (depth > 48 || conflicts.length >= 12) return reject(path,'Checkpoint structure is too deep',t);
    if ([b,m,t].some(uri)) {
      if (!(uri(b) && uri(m) && uri(t))) return reject(path,'Raster format changed',t);
      const raster = await mergePng(b,m,t,codec,ordered);
      return raster.conflict ? reject(path,raster.conflict,t) : raster.value;
    }
    if (Array.isArray(b) || Array.isArray(m) || Array.isArray(t)) {
      if (!(Array.isArray(b) && Array.isArray(m) && Array.isArray(t) && m.length === b.length && t.length === b.length))
        return reject(path,'Collection shape changed',t);
      const id = identity.find(key => b.length > 0 && b.every(item => record(item) &&
        (Number.isSafeInteger(item[key]) || typeof item[key] === 'string' && item[key])));
      if (id && (new Set(b.map(item => item[id])).size !== b.length ||
          ![m,t].every(list => list.every((item,i) => record(item) && item[id] === b[i][id]))))
        return reject(path,'Collection identities changed',t);
      if (!id && b.length > 1 && !same(m,t) && !same(m,b) && !same(t,b))
        return reject(path,'Collection has no stable item identities',t);
      const list = [];
      for (let i=0;i<b.length;i++) list.push(await visit(b[i],m[i],t[i],location(path,i),depth+1));
      return list;
    }
    if (record(b) && record(m) && record(t)) {
      const fields = [...new Set([...Object.keys(b),...Object.keys(m),...Object.keys(t)])];
      const raster = fields.some(key => geometry.has(key)) && [b,m,t].some(item => includesRaster(item));
      const result = /** @type {[string, unknown][]} */ ([]);
      for (const key of fields) {
        const at = location(path,key);
        const changed = !same(m[key],b[key]) || !same(t[key],b[key]);
        const formatTag = key === 'format' && typeof b[key] === 'string' && /\/v\d+$/.test(b[key]);
        if ((schema.has(key) || formatTag) && changed) {
          reject(at,'Checkpoint schema changed',t[key]);
        } else if (raster && geometry.has(key) && changed) {
          reject(at,'Checkpoint geometry changed',t[key]);
        } else if ([b,m,t].every(item => own(item,key))) {
          result.push([key,await visit(b[key],m[key],t[key],at,depth+1)]);
        } else {
          const slot = (/** @type {Record<string, unknown>} */ item) => own(item,key) ? {[key]:item[key]} : {};
          const output = mergeFields(slot(b),slot(m),slot(t));
          if (output.conflicts.length) reject(at,'Field was changed or removed',t[key]);
          else if (own(/** @type {object} */ (output.value),key)) result.push([key,/** @type {Record<string, unknown>} */ (output.value)[key]]);
        }
      }
      return Object.fromEntries(result);
    }
    if (typeof b === 'string' && typeof m === 'string' && typeof t === 'string') {
      const nested = [b,m,t].map(embedded);
      if (nested.some(Boolean)) {
        if (!nested.every(Boolean)) return reject(path,'Embedded checkpoint format changed',t);
        return spelling(await visit(nested[0],nested[1],nested[2],path,depth+1));
      }
      if ([b,m,t].some(notText)) {
        if (same(m,t) || same(m,b)) return t;
        if (same(t,b)) return m;
        return reject(path,'Opaque value changed on both branches',t);
      }
      const text = mergeGuiText(b,m,t,ordered);
      return text.conflict ? reject(path,'Overlapping text',t) : text.value;
    }
    if(ordered && ['number','boolean'].includes(typeof b) && typeof m===typeof b && typeof t===typeof b)
      return m===b?t:m;
    const merged = mergeFields(b,m,t);
    return merged.conflicts.length ? reject(path,'Overlapping field',t) : merged.value;
  }
  // A checkpoint envelope with a declared project can also carry local tool
  // state. Merge the document and keep the shared tip's surrounding controls.
  const isEnvelope = (/** @type {object} */ item) => record(item) && structured(item.project) &&
    (typeof item.version === 'number' || typeof item.version === 'string');
  const envelopes = [base,mine,theirs].map(isEnvelope);
  const envelope = envelopes.every(Boolean);
  if (!envelope && envelopes.some(Boolean)) return {conflicts:['Checkpoint envelope changed']};
  const [was, ours, shared] = /** @type {{ version?: unknown, project?: unknown }[]} */ ([base,mine,theirs]);
  if (envelope && (ours.version !== was.version || shared.version !== was.version))
    return {conflicts:['Checkpoint version changed']};
  const value = envelope ? {...theirs,project:await visit(was.project,ours.project,shared.project,'/project',0)} :
    await visit(base,mine,theirs,'',0);
  return {value,conflicts};
}

/**
 * @param {Uint8Array} base
 * @param {Uint8Array} mine
 * @param {Uint8Array} theirs
 * @param {{ pixels?: PngCodec, ordered?: boolean }} [options]
 * @returns {Promise<Reconciled>}
 */
export async function reconcileGuiCheckpoint(base, mine, theirs, { pixels = guiPng, ordered=false } = {}) {
  const pack = (/** @type {Uint8Array} */ bytes) => bytes.length <= limit ? {bytes,conflicts:[]} : {conflicts:['Merged checkpoint exceeds the size limit']};
  try {
    const states = [base,mine,theirs].map(parse);
    const format = states[0]?.format;
    if (!format || !states.every(item => item?.format === format)) return {conflicts:['Unsupported or changed checkpoint format']};
    const values = /** @type {Parsed[]} */ (states).map(item => item.value);
    if (format === 'json') {
      const [was, ours, shared] = /** @type {Item[]} every one parsed as this format */ (/** @type {unknown} */ (values));
      // A format lens document names its keyed collections: merge items by id.
      const lenses = values.map(keyedDescriptor);
      if (lenses.some(Boolean)) {
        if (!lenses.every(Boolean)) return {conflicts:['Keyed document description changed']};
        const result = mergeKeyedDocument(was,ours,shared,{ordered});
        if (result.conflicts.length) return {conflicts:result.conflicts};
        return {...pack(encoder.encode(spelling(result.value))),decision:result.decision};
      }
      const result = await mergeStructure(was,ours,shared,pixels,ordered);
      if (result.conflicts.length) return {conflicts:result.conflicts};
      return pack(encoder.encode(spelling(result.value)));
    }
    const [was, ours, shared] = /** @type {string[]} every other format parses to text */ (values);
    if (format === 'text') {
      const result = mergeGuiText(was,ours,shared,ordered);
      return result.conflict ? {conflicts:['Overlapping text']} : pack(encoder.encode(result.value));
    }
    const result = await mergePng(was,ours,shared,pixels,ordered);
    if (result.conflict) return {conflicts:[result.conflict]};
    const png = /** @type {string} no conflict, so a value */ (result.value);
    return pack(format === 'png' ? pngBytes(png) : encoder.encode(png));
  } catch (error) {
    return {conflicts:[error instanceof Error && error.message === 'Semi-transparent pixels require an independent fork.'
      ? 'Semi-transparent pixels' : 'Checkpoint format or pixel decoding']};
  }
}
