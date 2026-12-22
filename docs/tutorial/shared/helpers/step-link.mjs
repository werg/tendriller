// Link a bounded scalar step module to WASI without calling a host compiler.
// The adapter's only host imports are fd_read and fd_write. Rebase direct
// calls past those imports. Reject every feature we cannot relocate.
const adapter = Uint8Array.from(
  atob(
    'AGFzbQEAAAABEgNgBH9/f38Bf2ADf39/AGAAAAJPAxZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxB2ZkX3JlYWQAABZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCGZkX3dyaXRlAAADYXBwBHN0ZXAAAQMCAQIFBAEBAwMHEwIGbWVtb3J5AgAGX3N0YXJ0AAMKoQIBngIBBn9BwMQHIQBBgIAEQZiABDYCAEGEgARBAzYCAEGIgARBADYCAEGMgAQgADYCAEEAQYCABEECQZCABBAABEAAC0GYgAQsAABBmYAELQAAQZqABC0AABACQaCABCECA0AgBEEGSARAIANBCHQhAyABIABJBEAgAyABLQAAciEDCyABQQFqIQEgBEEIaiEECyAEQQZrIQQgAyAEdkE/cSEFIAJBPSAFQcEAQccAQXxBbUFwIAVBPkYbIAVBPkkbIAVBNEkbIAVBGkkbaiABQQhsIARrIABBCGxBBWpLGzoAACACQQFqIQIgASAASSAEcg0AC0GAgARBoIAENgIAQYSABCACQaCABGs2AgBBAUGAgARBAUGQgAQQAQRAAAsL'
  ),
  (c) => c.charCodeAt(0)
);
/** @type {() => never} */
const fail = () => {
  throw Error('Expected scalar Wasm with a fixed one-page env.memory and step(i32,i32,i32).');
};
/** @type {(n: number) => number[]} */
const enc = (n) => (n < 128 ? [n] : [128 | (n & 127), ...enc(n >>> 7)]);
const str = (/** @type {string} */ s) => [s.length, ...Array.from(s, (c) => c.charCodeAt(0))];
function reader(/** @type {Uint8Array | readonly number[]} */ input) {
  const data = /** @type {Uint8Array} */ (input);
  let pos = 0;
  const byte = () => (pos < data.length ? data[pos++] : fail());
  /** @returns {number} */
  function num() {
    let n = 0;
    for (let i = 0; i < 5; i++) {
      const b = byte();
      n += (b & 127) * 2 ** (i * 7);
      if (b < 128) return n;
    }
    fail();
  }
  function take(/** @type {number} */ n) {
    if (n > data.length - pos) fail();
    pos += n;
    return data.subarray(pos - n, pos);
  }
  const bytes = () => take(num());
  return { byte, num, bytes, take, left: () => data.length - pos, rest: () => take(data.length - pos) };
}
function sections(/** @type {Uint8Array} */ data) {
  const r = reader(data),
    map = /** @type {Record<string, Uint8Array>} the header, then each section by id */ ({});
  map.header = r.take(8);
  while (r.left()) {
    const id = r.byte(),
      body = r.bytes();
    if (id === 0) continue;
    if (![1, 2, 3, 5, 6, 7, 10, 11, 12].includes(id) || map[id]) fail();
    map[id] = body;
  }
  return map;
}
/**
 * @param {Uint8Array} body
 * @param {(id: number) => number} index
 * @param {number} [length]
 */
function relocate(body, index, length) {
  const r = reader(body),
    out = /** @type {number[]} */ ([]);
  const byte = () => {
    const v = r.byte();
    out.push(v);
    return v;
  };
  function leb() {
    while (byte() & 128) {}
  }
  const locals = r.num();
  out.push(...enc(locals));
  for (let i = 0; i < locals; i++) {
    leb();
    byte();
  }
  while (r.left()) {
    const op = byte();
    if (op === 0x10) out.push(...enc(index(r.num())));
    else if (op === 0x41 && length !== undefined) {
      const start = r.left();
      const n = r.num();
      if (n === 123456) out.push(128 | (length & 127), 128 | ((length >>> 7) & 127), length >>> 14);
      else out.push(...body.subarray(body.length - start, body.length - r.left()));
    } else if (op === 0x0e) {
      const n = r.num();
      out.push(...enc(n));
      for (let i = 0; i <= n; i++) leb();
    } else if (op >= 0x28 && op <= 0x3e) {
      leb();
      leb();
    } else if (op === 0x43 || op === 0x44) out.push(...r.take(op === 0x43 ? 4 : 8));
    else if (
      (op >= 2 && op <= 4) ||
      op === 12 ||
      op === 13 ||
      (op >= 0x20 && op <= 0x24) ||
      op === 0x41 ||
      op === 0x42
    )
      leb();
    else if (op === 0xfc) {
      const sub = byte();
      if (sub === 10) {
        leb();
        leb();
      } else if (sub === 11) leb();
      else if (sub > 7) fail();
    } else if (![0, 1, 5, 11, 15, 26, 27].includes(op) && !(op >= 0x45 && op <= 0xc4)) fail();
  }
  return [...enc(out.length), ...out];
}
/**
 * @param {Uint8Array<ArrayBuffer>} module
 * @param {number} length
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function linkStep(module, length) {
  if (!Number.isInteger(length) || length < 4 || length > 65536 || !WebAssembly.validate(module)) fail();
  const s = sections(module),
    a = sections(adapter);
  const imp = reader(s[2] ?? []);
  const name = (/** @type {ReturnType<typeof reader>} */ r) => new TextDecoder().decode(r.bytes());
  if (imp.num() !== 1 || name(imp) !== 'env' || name(imp) !== 'memory' || imp.byte() !== 2 || s[5]) fail();
  const flags = imp.num();
  if (flags > 1 || imp.num() !== 1 || (flags === 1 && imp.num() !== 1)) fail();
  const ex = reader(s[7] ?? []);
  let step = /** @type {number | undefined} */ (undefined);
  for (let i = ex.num(); i > 0; i--) {
    const field = name(ex),
      kind = ex.byte(),
      id = ex.num();
    if (field === 'step' && kind === 0) step = id + 2;
  }
  if (step === undefined) fail();
  const types = reader(s[1]),
    nt = types.num(),
    extra = reader(a[1]),
    added = extra.num();
  const funcs = reader(s[3]),
    nf = funcs.num(),
    code = reader(s[10]),
    wrap = reader(a[10]);
  if (code.num() !== nf || wrap.num() !== 1) fail();
  const parts = /** @type {(Uint8Array | number[])[]} */ ([s.header]);
  const emit = (/** @type {number} */ id, /** @type {(Uint8Array | number[])[]} */ ...chunks) =>
    parts.push([id, ...enc(chunks.reduce((n, c) => n + c.length, 0))], ...chunks);
  emit(1, enc(nt + added), types.rest(), extra.rest());
  const wasi = (/** @type {string} */ field) => [...str('wasi_snapshot_preview1'), ...str(field), 0, ...enc(nt)];
  emit(2, [2, ...wasi('fd_read'), ...wasi('fd_write')]);
  emit(3, enc(nf + 1), funcs.rest(), enc(nt + 2));
  emit(5, a[5]);
  if (s[6]) emit(6, s[6]);
  emit(7, [2, ...str('memory'), 2, 0, ...str('_start'), 0, ...enc(nf + 2)]);
  if (s[12]) emit(12, s[12]);
  const bodies = /** @type {number[][]} */ ([]);
  for (let i = 0; i < nf; i++) bodies.push(relocate(code.bytes(), (id) => id + 2));
  bodies.push(relocate(wrap.bytes(), (id) => (id === 2 ? /** @type {number} checked above */ (step) : id), length));
  emit(10, enc(nf + 1), bodies.flat());
  if (s[11]) emit(11, s[11]);
  const result = Uint8Array.from(parts.flatMap((x) => Array.from(x)));
  if (!WebAssembly.validate(result)) fail();
  return result;
}
