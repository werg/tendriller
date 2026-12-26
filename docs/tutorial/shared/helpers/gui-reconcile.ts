
import { keyedDescriptor, mergeKeyedDocument } from './format-lens.ts';
import type { Item } from './format-lens.ts';

/** How a PNG's pixels are read and written back; a page's canvas unless a caller gives its own. */
export interface PngCodec {
  decode(url: string, width: number, height: number): Promise<Uint8ClampedArray>;
  encode(pixels: Uint8ClampedArray, width: number, height: number): Promise<string>;
}

/** A checkpoint's bytes as merging reads them: a JSON document, or a PNG, its data URL or plain text as a string. */
export type Parsed = { format: 'json'; value: object } | { format: 'png' | 'png-uri' | 'text'; value: string };

/** The merged checkpoint, or why there is none. */
export interface Reconciled {
  bytes?: Uint8Array;
  conflicts: string[];
  decision?: 'disjoint' | 'fields' | 'kept' | 'conflict';
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();
const pngPrefix = 'data:image/png;base64,';
const limit = 32 * 1024 * 1024;
const rasterLimit = 1024;
const token = /^(?:[a-z\d+/_-]{256,}={0,2}|(?:[0-9a-f]{2}){16,})$/i;
const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const own = (value: object, key: PropertyKey): boolean => Object.hasOwn(value, key);
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Arrays are read by their indexes too. */
const structured = (value: unknown): value is Record<string, unknown> => record(value) || Array.isArray(value);
const spelling = (value: unknown): string => JSON.stringify(value);
const same = (a: unknown, b: unknown): boolean => a === b || (structured(a) && structured(b) && spelling(a) === spelling(b));
const uri = (value: unknown): value is `data:image/png;base64,${string}` => typeof value === 'string' && value.startsWith(pngPrefix);
const geometry = new Set(['width', 'height', 'frameCount', 'layerCount', 'layout', 'hiddenFrames']);
const schema = new Set(['version', 'schemaVersion', 'modelVersion']);
const identity = ['id', 'path', 'key', 'address'];

function pngShape(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 24 || bytes.length > 8 * 1024 * 1024 || view.getUint32(0) !== 0x89504e47 ||
      view.getUint32(4) !== 0x0d0a1a0a || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return null;
  const width = view.getUint32(16), height = view.getUint32(20);
  return width >= 1 && height >= 1 && width <= rasterLimit && height <= rasterLimit ? { width, height } : null;
}

function pngBytes(url: string): Uint8Array<ArrayBuffer> {
  if (!uri(url) || url.length > 12 * 1024 * 1024) throw Error('Unsupported PNG data.');
  const base64 = url.slice(pngPrefix.length);
  return Uint8Array.fromBase64 ? Uint8Array.fromBase64(base64) : Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

function pngUrl(bytes: Uint8Array): string {
  if (bytes.toBase64) return pngPrefix + bytes.toBase64();
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x4000) parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x4000)));
  return pngPrefix + btoa(parts.join(''));
}

function parse(bytes: unknown): Parsed | null {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > limit) return null;
  if (pngShape(bytes)) return { format: 'png', value: pngUrl(bytes) };
  const text = decoder.decode(bytes);
  if (control.test(text)) return null;
  if (uri(text)) return pngShape(pngBytes(text)) ? { format: 'png-uri', value: text } : null;
  if (text.startsWith('data:') || token.test(text.trim())) return null;
  if (/^\s*[{[]/.test(text)) {
    const value = JSON.parse(text);
    return structured(value) ? { format: 'json', value } : null;
  }
  return { format: 'text', value: text };
}

export function guiCheckpointFormat(bytes: unknown): Parsed['format'] | null {
  try { return parse(bytes)?.format ?? null; }
  catch { return null; }
}

export function guiSameProject(before: BufferSource, after: BufferSource): boolean {
  function sameValue(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key)
      && sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
  }
  try { return sameValue(JSON.parse(decoder.decode(before)), JSON.parse(decoder.decode(after))); }
  catch { return false; }
}

/** A saved point, by its id and the file it saved. */
export interface RecoveryPoint {
  id: string;
  path?: string;
}

/** A window recovered on this device: its points, and the task that would share it again. */
export interface RecoveredWindow<Point extends RecoveryPoint> {
  build?: string | null;
  app?: string;
  entries: readonly Point[];
  recovery?: {
    window?: string;
    task?: {
      scope?: string;
      basis?: { build?: string | null; point?: string };
      intent?: { route?: string };
    };
  };
}

/** The shared window it came from. */
export interface SharedWindowRecord<Point extends RecoveryPoint> {
  id: string;
  build?: string | null;
  app?: string;
  entries: readonly Point[];
}

export function guiRecoveryBasis<Mine extends RecoveryPoint, Theirs extends RecoveryPoint>(
  recovered: RecoveredWindow<Mine>,
  shared: SharedWindowRecord<Theirs>,
  page: string,
) {
  const { window, task } = recovered.recovery || {};
  if (window !== shared.id || task?.scope !== page || task.basis?.build !== shared.build ||
      recovered.build !== shared.build || recovered.app !== shared.app)
    throw Error('The recovery needs its original shared application and build.');
  const base = shared.entries.find((point) => point.id === task.basis?.point);
  const head = shared.entries.at(-1), mine = recovered.entries.at(-1);
  if (!base || !head || !mine || base.path !== head.path || mine.path !== head.path || task.intent?.route !== mine.path)
    throw Error('The original shared checkpoint is unavailable. The recovered copy is still available in Apps.');
  return { base, head, mine };
}

function splice(base: string, text: string): { start: number; end: number; text: string } {
  let start = 0, end = 0;
  const max = Math.min(base.length, text.length);
  while (start < max && base[start] === text[start]) start++;
  while (end < max - start && base[base.length - 1 - end] === text[text.length - 1 - end]) end++;
  return { start, end: base.length - end, text: text.slice(start, text.length - end) };
}

export function mergeGuiText(base: string, mine: string, theirs: string, ordered = false): { value: string; conflict: boolean } {
  if (mine === base || mine === theirs) return { value: theirs, conflict: false };
  if (theirs === base) return { value: mine, conflict: false };
  const spans = [splice(base, mine), splice(base, theirs)].sort((a, b) => a.start - b.start);
  const [first, second] = spans;
  if (!first || !second) return { value: theirs, conflict: true };
  // Same range, same anchor. Keep both insertions in log order. For a
  // replacement, the later edit owns only that range.
  if (ordered && first.start === second.start && first.end === second.end) {
    const prefix = first.start === first.end ? second.text : '';
    return { value: base.slice(0, first.start) + prefix + first.text + base.slice(first.end), conflict: false };
  }
  if (first.end > second.start || first.start === second.start ||
      (first.end === second.start && second.start === second.end))
    return { value: theirs, conflict: true };
  return {
    value: base.slice(0, first.start) + first.text + base.slice(first.end, second.start) +
      second.text + base.slice(second.end),
    conflict: false,
  };
}

export function mergeGuiPixels(
  base: Uint8ClampedArray,
  mine: Uint8ClampedArray,
  theirs: Uint8ClampedArray,
  ordered = false,
): { value: Uint8ClampedArray<ArrayBuffer>; conflicts: number } {
  if (!(base instanceof Uint8ClampedArray) || !(mine instanceof Uint8ClampedArray) ||
      !(theirs instanceof Uint8ClampedArray) || base.length !== mine.length || base.length !== theirs.length ||
      !base.length || base.length % 4) throw Error('Incompatible pixel buffers.');
  const value = new Uint8ClampedArray(theirs);
  const samePixel = (a: Uint8ClampedArray, b: Uint8ClampedArray, i: number) =>
    a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2] && a[i + 3] === b[i + 3];
  let conflicts = 0;
  for (let i = 0; i < base.length; i += 4) {
    if (samePixel(base, mine, i) || samePixel(mine, theirs, i)) continue;
    if (ordered || samePixel(base, theirs, i)) value.set(mine.subarray(i, i + 4), i);
    else conflicts++;
  }
  return { value, conflicts };
}

function surface(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
  if (!context) throw Error('Canvas is unavailable.');
  return { canvas, context };
}

export const guiPng: PngCodec = {
  async decode(url, width, height) {
    const png = pngBytes(url);
    const shape = pngShape(png);
    if (!shape || shape.width !== width || shape.height !== height) throw Error('Unexpected image dimensions.');
    const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }), { colorSpaceConversion: 'none' });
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
    context.putImageData(new ImageData(pixels as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
    return canvas.toDataURL('image/png');
  },
};

/** A JSON document kept as a string. */
function embedded(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string' || !/^\s*[{[]/.test(value)) return null;
  try {
    const data = JSON.parse(value);
    return structured(data) ? data : null;
  } catch { return null; }
}

function includesRaster(value: unknown, depth = 0): boolean {
  if (depth > 48) return false;
  if (uri(value)) return true;
  const tree = embedded(value) ?? value;
  return structured(tree) && Object.values(tree).some((item) => includesRaster(item, depth + 1));
}

export async function guiSameCheckpoint(
  before: Uint8Array,
  after: Uint8Array,
  { pixels = guiPng }: { pixels?: Pick<PngCodec, 'decode'> } = {},
): Promise<boolean> {
  async function equal(a: unknown, b: unknown, depth: number): Promise<boolean> {
    if (depth > 48) return false;
    if (a === b) return true;
    if (uri(a) && uri(b)) {
      const shape = pngShape(pngBytes(a)), other = pngShape(pngBytes(b));
      if (!shape || !other || shape.width !== other.width || shape.height !== other.height) return false;
      const [x, y] = await Promise.all([a, b].map((url) => pixels.decode(url, shape.width, shape.height)));
      return x !== undefined && y !== undefined && x.length === shape.width * shape.height * 4 && x.length === y.length && x.every((byte, i) => byte === y[i]);
    }
    const aw = embedded(a), bw = embedded(b);
    if ((aw === null) !== (bw === null)) return false;
    const av = aw ?? a, bv = bw ?? b;
    if (!structured(av) || !structured(bv) || Array.isArray(av) !== Array.isArray(bv)) return false;
    const keys = Object.keys(av);
    if (keys.length !== Object.keys(bv).length) return false;
    for (const key of keys) if (!own(bv, key) || !await equal(av[key], bv[key], depth + 1)) return false;
    return true;
  }
  try {
    const a = parse(before), b = parse(after);
    return !!a && a.format === b?.format && await equal(a.value, b.value, 0);
  } catch { return false; }
}

function location(path: string, key: string | number): string {
  return path + '/' + String(key).replaceAll('~', '~0').replaceAll('/', '~1');
}

async function mergePng(
  base: string,
  mine: string,
  theirs: string,
  codec: PngCodec,
  ordered: boolean,
): Promise<{ value: string; conflict?: undefined } | { conflict: string; value?: undefined }> {
  const shapes = [base, mine, theirs].map((url) => pngShape(pngBytes(url)));
  const shape = shapes[0];
  if (!shape || !shapes.every((item) => item && item.width === shape.width && item.height === shape.height))
    return { conflict: 'Raster dimensions changed' };
  if (mine === base || mine === theirs) return { value: theirs };
  if (theirs === base) return { value: mine };
  const { width, height } = shape;
  const planes = await Promise.all([base, mine, theirs].map((url) => codec.decode(url, width, height)));
  const [basePlane, minePlane, theirPlane] = planes;
  if (!basePlane || !minePlane || !theirPlane || planes.some((plane) => plane.length !== width * height * 4)) return { conflict: 'Invalid raster data' };
  const pixels = mergeGuiPixels(basePlane, minePlane, theirPlane, ordered);
  if (pixels.conflicts) return { conflict: `${pixels.conflicts} overlapping ${pixels.conflicts === 1 ? 'pixel' : 'pixels'}` };
  const value = await codec.encode(pixels.value, width, height);
  const output = pngShape(pngBytes(value));
  return output?.width === width && output.height === height ? { value } : { conflict: 'Invalid encoded raster' };
}

async function mergeStructure(
  base: object,
  mine: object,
  theirs: object,
  codec: PngCodec,
  ordered: boolean,
): Promise<{ value?: unknown; conflicts: string[] }> {
  const { mergeFields } = await import('./operation.ts');
  const conflicts: string[] = [];
  const reject = (path: string, reason: string, value: unknown): unknown => {
    if (conflicts.length < 12) conflicts.push(path ? `${path} · ${reason}` : reason);
    return value;
  };
  const notText = (value: string) => value.startsWith('data:') || control.test(value) || token.test(value.trim());
  async function visit(b: unknown, m: unknown, t: unknown, path: string, depth: number): Promise<unknown> {
    if (depth > 48 || conflicts.length >= 12) return reject(path, 'Checkpoint structure is too deep', t);
    if ([b, m, t].some(uri)) {
      if (!(uri(b) && uri(m) && uri(t))) return reject(path, 'Raster format changed', t);
      const raster = await mergePng(b, m, t, codec, ordered);
      return raster.conflict !== undefined ? reject(path, raster.conflict, t) : raster.value;
    }
    if (Array.isArray(b) || Array.isArray(m) || Array.isArray(t)) {
      if (!(Array.isArray(b) && Array.isArray(m) && Array.isArray(t) && m.length === b.length && t.length === b.length))
        return reject(path, 'Collection shape changed', t);
      const id = identity.find((key) => b.length > 0 && b.every((item) => record(item) &&
        (Number.isSafeInteger(item[key]) || typeof item[key] === 'string' && item[key])));
      if (id && (new Set(b.map((item) => item[id])).size !== b.length ||
          ![m, t].every((list) => list.every((item, i) => record(item) && item[id] === (b[i] as Record<string, unknown>)[id]))))
        return reject(path, 'Collection identities changed', t);
      if (!id && b.length > 1 && !same(m, t) && !same(m, b) && !same(t, b))
        return reject(path, 'Collection has no stable item identities', t);
      const list: unknown[] = [];
      for (let i = 0; i < b.length; i++) list.push(await visit(b[i], m[i], t[i], location(path, i), depth + 1));
      return list;
    }
    if (record(b) && record(m) && record(t)) {
      const fields = [...new Set([...Object.keys(b), ...Object.keys(m), ...Object.keys(t)])];
      const raster = fields.some((key) => geometry.has(key)) && [b, m, t].some((item) => includesRaster(item));
      const result: [string, unknown][] = [];
      for (const key of fields) {
        const at = location(path, key);
        const changed = !same(m[key], b[key]) || !same(t[key], b[key]);
        const formatTag = key === 'format' && typeof b[key] === 'string' && /\/v\d+$/.test(b[key]);
        if ((schema.has(key) || formatTag) && changed) {
          reject(at, 'Checkpoint schema changed', t[key]);
        } else if (raster && geometry.has(key) && changed) {
          reject(at, 'Checkpoint geometry changed', t[key]);
        } else if ([b, m, t].every((item) => own(item, key))) {
          result.push([key, await visit(b[key], m[key], t[key], at, depth + 1)]);
        } else {
          const slot = (item: Record<string, unknown>) => own(item, key) ? { [key]: item[key] } : {};
          const output = mergeFields(slot(b), slot(m), slot(t));
          if (output.conflicts.length) reject(at, 'Field was changed or removed', t[key]);
          else if (own(output.value as object, key)) result.push([key, (output.value as Record<string, unknown>)[key]]);
        }
      }
      return Object.fromEntries(result);
    }
    if (typeof b === 'string' && typeof m === 'string' && typeof t === 'string') {
      const nested = [b, m, t].map(embedded);
      if (nested.some(Boolean)) {
        if (!nested.every(Boolean)) return reject(path, 'Embedded checkpoint format changed', t);
        return spelling(await visit(nested[0], nested[1], nested[2], path, depth + 1));
      }
      if ([b, m, t].some(notText)) {
        if (same(m, t) || same(m, b)) return t;
        if (same(t, b)) return m;
        return reject(path, 'Opaque value changed on both branches', t);
      }
      const text = mergeGuiText(b, m, t, ordered);
      return text.conflict ? reject(path, 'Overlapping text', t) : text.value;
    }
    if (ordered && ['number', 'boolean'].includes(typeof b) && typeof m === typeof b && typeof t === typeof b)
      return m === b ? t : m;
    const merged = mergeFields(b, m, t);
    return merged.conflicts.length ? reject(path, 'Overlapping field', t) : merged.value;
  }
  // A checkpoint envelope with a declared project can also carry local tool
  // state. Merge the document and keep the shared tip's surrounding controls.
  const isEnvelope = (item: object) => record(item) && structured(item.project) &&
    (typeof item.version === 'number' || typeof item.version === 'string');
  const envelopes = [base, mine, theirs].map(isEnvelope);
  const envelope = envelopes.every(Boolean);
  if (!envelope && envelopes.some(Boolean)) return { conflicts: ['Checkpoint envelope changed'] };
  const [was, ours, shared] = [base, mine, theirs] as { version?: unknown; project?: unknown }[];
  if (envelope && (!was || !ours || !shared || ours.version !== was.version || shared.version !== was.version))
    return { conflicts: ['Checkpoint version changed'] };
  const value = envelope && was && ours && shared ? { ...theirs, project: await visit(was.project, ours.project, shared.project, '/project', 0) } :
    await visit(base, mine, theirs, '', 0);
  return { value, conflicts };
}

export async function reconcileGuiCheckpoint(
  base: Uint8Array,
  mine: Uint8Array,
  theirs: Uint8Array,
  { pixels = guiPng, ordered = false }: { pixels?: PngCodec; ordered?: boolean } = {},
): Promise<Reconciled> {
  const pack = (bytes: Uint8Array): Reconciled => bytes.length <= limit ? { bytes, conflicts: [] } : { conflicts: ['Merged checkpoint exceeds the size limit'] };
  try {
    const states = [base, mine, theirs].map(parse);
    const format = states[0]?.format;
    if (!format || !states.every((item) => item?.format === format)) return { conflicts: ['Unsupported or changed checkpoint format'] };
    const values = (states as Parsed[]).map((item) => item.value);
    if (format === 'json') {
      const [was, ours, shared] = values as Item[];
      if (!was || !ours || !shared) return { conflicts: ['Unsupported or changed checkpoint format'] };
      // A format lens document names its keyed collections: merge items by id.
      const lenses = values.map(keyedDescriptor);
      if (lenses.some(Boolean)) {
        if (!lenses.every(Boolean)) return { conflicts: ['Keyed document description changed'] };
        const result = mergeKeyedDocument(was, ours, shared, { ordered });
        if (result.conflicts.length) return { conflicts: result.conflicts };
        return { ...pack(encoder.encode(spelling(result.value))), decision: result.decision };
      }
      const result = await mergeStructure(was, ours, shared, pixels, ordered);
      if (result.conflicts.length) return { conflicts: result.conflicts };
      return pack(encoder.encode(spelling(result.value)));
    }
    const [was, ours, shared] = values as string[];
    if (was === undefined || ours === undefined || shared === undefined) return { conflicts: ['Unsupported or changed checkpoint format'] };
    if (format === 'text') {
      const result = mergeGuiText(was, ours, shared, ordered);
      return result.conflict ? { conflicts: ['Overlapping text'] } : pack(encoder.encode(result.value));
    }
    const result = await mergePng(was, ours, shared, pixels, ordered);
    if (result.conflict !== undefined) return { conflicts: [result.conflict] };
    return pack(format === 'png' ? pngBytes(result.value) : encoder.encode(result.value));
  } catch (error) {
    return {
      conflicts: [error instanceof Error && error.message === 'Semi-transparent pixels require an independent fork.'
        ? 'Semi-transparent pixels' : 'Checkpoint format or pixel decoding'],
    };
  }
}
