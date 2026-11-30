// Two-layer private publication crypto, deterministic padded bundle packing,
// and encrypted branch resolution (zero `node:*` imports; WebCrypto only).

export const PRIVATE_BUNDLE_FORMAT = 'tendriller-enc-bundle/v1';
export const PRIVATE_RELEASE_FORMAT = 'tendriller-encrypted-release/v1';
export const PRIVATE_PUBLICATIONS_FORMAT = 'tendriller-private-publications/v1';
export const DEFAULT_INLINE_BLOB_LIMIT = 256 * 1024;
export const MIN_PADDING_BUCKET = 4096;

const MAGIC = new Uint8Array([0x54, 0x45, 0x4e, 0x43]); // "TENC"
const HEX32 = /^[0-9a-f]{64}$/u;
const HEX_NONCE = /^[0-9a-f]{24}$/u;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

const fail = (code, message = code) => Object.assign(new Error(message), { code });

function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function sha256Hex(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)));
}

/** Round `size` up to the next power-of-2 padding bucket (minimum `minBucket`). */
export function paddedBucketSize(size, minBucket = MIN_PADDING_BUCKET) {
  let bucket = Math.max(256, minBucket);
  while (bucket < size) bucket *= 2;
  return bucket;
}

/**
 * Deterministically pack `[{ path, bytes, type }]` into one padded binary bundle:
 *   4B magic ("TENC") || 4B big-endian uint32 headerLen || UTF-8 JSON header || raw file bytes || zero padding
 * Every file's SHA-256 is recorded in the header; `plainRootHash` is SHA-256 of the canonical JSON header.
 */
export async function packEncryptedBundle(entries, { minBucket = MIN_PADDING_BUCKET } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw fail('private_bundle_empty', 'Encrypted bundle requires at least one file.');
  }
  const sorted = [...entries]
    .map(entry => ({
      path: String(entry.path),
      type: String(entry.type || 'application/octet-stream'),
      bytes: entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const manifest = [];
  let offset = 0;
  for (const item of sorted) {
    const sha256 = await sha256Hex(item.bytes);
    manifest.push({ path: item.path, type: item.type, offset, size: item.bytes.byteLength, sha256 });
    offset += item.bytes.byteLength;
  }
  const headerBytes = encoder.encode(JSON.stringify({ format: PRIVATE_BUNDLE_FORMAT, files: manifest }));
  const plainRootHash = await sha256Hex(headerBytes);
  const rawLen = 8 + headerBytes.byteLength + offset;
  const totalLen = minBucket > 0 ? paddedBucketSize(rawLen, minBucket) : rawLen;
  const out = new Uint8Array(totalLen);
  out.set(MAGIC, 0);
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(4, headerBytes.byteLength, false);
  out.set(headerBytes, 8);
  let cursor = 8 + headerBytes.byteLength;
  for (const item of sorted) {
    out.set(item.bytes, cursor);
    cursor += item.bytes.byteLength;
  }
  return {
    bytes: out,
    plainRootHash,
    files: manifest.map(({ path, sha256, size, type }) => ({ path, sha256, size, type })),
  };
}

/** Unpack and integrity-check a decrypted `tendriller-enc-bundle/v1` buffer. */
export async function unpackEncryptedBundle(bytes, { expectedRootHash } = {}) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (buf.byteLength < 8 || buf[0] !== MAGIC[0] || buf[1] !== MAGIC[1] || buf[2] !== MAGIC[2] || buf[3] !== MAGIC[3]) {
    throw fail('private_bundle_invalid', 'Invalid encrypted bundle header magic.');
  }
  const headerLen = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(4, false);
  if (headerLen === 0 || 8 + headerLen > buf.byteLength) {
    throw fail('private_bundle_invalid', 'Truncated encrypted bundle header.');
  }
  const headerBytes = buf.subarray(8, 8 + headerLen);
  const actualRootHash = await sha256Hex(headerBytes);
  if (expectedRootHash && actualRootHash !== expectedRootHash) {
    throw fail('private_bundle_root_mismatch', 'Encrypted bundle root hash does not match signed manifest.');
  }
  const header = JSON.parse(decoder.decode(headerBytes));
  if (header?.format !== PRIVATE_BUNDLE_FORMAT || !Array.isArray(header.files)) {
    throw fail('private_bundle_invalid', 'Unsupported encrypted bundle format.');
  }
  const dataStart = 8 + headerLen;
  const files = new Map();
  for (const entry of header.files) {
    if (!entry || typeof entry.path !== 'string' || !Number.isSafeInteger(entry.offset) || !Number.isSafeInteger(entry.size) ||
        entry.offset < 0 || entry.size < 0 || dataStart + entry.offset + entry.size > buf.byteLength ||
        typeof entry.sha256 !== 'string' || !HEX32.test(entry.sha256)) {
      throw fail('private_bundle_invalid', 'Malformed file entry in encrypted bundle.');
    }
    const slice = buf.slice(dataStart + entry.offset, dataStart + entry.offset + entry.size);
    if ((await sha256Hex(slice)) !== entry.sha256) {
      throw fail('private_bundle_hash_mismatch', `File integrity check failed for ${entry.path}.`);
    }
    files.set(entry.path, { bytes: slice, type: String(entry.type || 'application/octet-stream'), sha256: entry.sha256 });
  }
  return { plainRootHash: actualRootHash, files };
}

async function deriveBlobAesKey(epochKey, logId, group, epoch, nonceHex) {
  if (!(epochKey instanceof Uint8Array) || epochKey.byteLength !== 32) {
    throw fail('private_pub_key_invalid', 'Expected a 32-byte epoch key.');
  }
  if (!HEX32.test(logId)) throw fail('private_pub_log_invalid', 'Expected 64-hex logId.');
  if (group !== 'default' && !HEX32.test(group)) throw fail('private_pub_group_invalid', 'Invalid key group.');
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw fail('private_pub_epoch_invalid', 'Invalid epoch.');
  if (!HEX_NONCE.test(nonceHex)) throw fail('private_pub_nonce_invalid', 'Expected 24-hex nonce.');
  const baseKey = await crypto.subtle.importKey('raw', epochKey, 'HKDF', false, ['deriveKey']);
  const info = encoder.encode(`tendriller/private-pub/v1:${logId}:${group}:${epoch}:${nonceHex}`);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: fromHex(logId), info },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function blobAad(logId, group, epoch, plainHash) {
  return encoder.encode(`tendriller/private-pub/v1:${logId}:${group}:${epoch}:${plainHash}`);
}

/** Encrypt one plaintext blob (bundle or external asset) under a group's epoch key with HKDF-AES-256-GCM. */
export async function encryptPrivateBlob({ bytes, epochKey, logId, group = 'default', epoch = 0, plainHash, nonce, padBucket = 0 }) {
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const actualPlainHash = plainHash ?? await sha256Hex(raw);
  let payload = raw;
  if (padBucket > 0) {
    const target = paddedBucketSize(4 + raw.byteLength, padBucket);
    const padded = new Uint8Array(target);
    new DataView(padded.buffer).setUint32(0, raw.byteLength, false);
    padded.set(raw, 4);
    payload = padded;
  }
  const iv = nonce ? (typeof nonce === 'string' ? fromHex(nonce) : nonce) : crypto.getRandomValues(new Uint8Array(12));
  const nonceHex = toHex(iv);
  const key = await deriveBlobAesKey(epochKey, logId, group, epoch, nonceHex);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: blobAad(logId, group, epoch, actualPlainHash) },
    key,
    payload,
  ));
  const cipherHash = await sha256Hex(ciphertext);
  return {
    ciphertext,
    cipherHash,
    cipherSize: ciphertext.byteLength,
    plainHash: actualPlainHash,
    plainSize: raw.byteLength,
    nonce: nonceHex,
    epoch,
    group,
  };
}

/** Verify ciphertext hash, decrypt with HKDF-AES-256-GCM, and verify plaintext SHA-256. */
export async function decryptPrivateBlob({ ciphertext, epochKey, logId, group = 'default', epoch = 0, plainHash, cipherHash, nonce, padded = false }) {
  const raw = ciphertext instanceof Uint8Array ? ciphertext : new Uint8Array(ciphertext);
  if (cipherHash && (await sha256Hex(raw)) !== cipherHash) {
    throw fail('private_blob_cipher_mismatch', 'Encrypted blob hash does not match signed manifest.');
  }
  const nonceHex = typeof nonce === 'string' ? nonce : toHex(nonce);
  const key = await deriveBlobAesKey(epochKey, logId, group, epoch, nonceHex);
  let plain = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromHex(nonceHex), additionalData: blobAad(logId, group, epoch, plainHash) },
    key,
    raw,
  ));
  if (padded) {
    if (plain.byteLength < 4) throw fail('private_blob_invalid', 'Truncated padded private blob.');
    const len = new DataView(plain.buffer, plain.byteOffset, plain.byteLength).getUint32(0, false);
    if (4 + len > plain.byteLength) throw fail('private_blob_invalid', 'Invalid padded private blob length.');
    plain = plain.slice(4, 4 + len);
  }
  // A bundle's `plainHash` is its `plainRootHash` (the header hash), verified by
  // `unpackEncryptedBundle`; an external asset is verified by `openPrivateBlob`.
  return plain;
}

/**
 * Fetched ciphertext of one external asset of a release (`release.blobs[path]`) to its verified
 * plaintext: the ciphertext hash, the AEAD (bound to log, group, epoch and plaintext hash) and the
 * plaintext hash and size the signed manifest names must all match.
 */
export async function openPrivateBlob({ ciphertext, epochKey, logId, meta }) {
  const plain = await decryptPrivateBlob({
    ciphertext,
    epochKey,
    logId,
    group: meta.group,
    epoch: meta.epoch,
    plainHash: meta.plainHash,
    cipherHash: meta.cipherHash,
    nonce: meta.nonce,
    padded: true,
  });
  if ((await sha256Hex(plain)) !== meta.plainHash || plain.byteLength !== meta.plainSize) {
    throw fail('private_blob_plain_mismatch', `Decrypted asset ${meta.cipherHash} failed integrity check.`);
  }
  return plain;
}

/**
 * Prepare an encrypted two-layer private release:
 * - Packs core app files (`entry`, CSS, JS chunks, small assets) into one padded AEAD bundle blob.
 * - Encrypts large / explicitly external `encryptedBlobs` individually as separate padded AEAD blobs.
 * Returns `{ release, uploads: [{ cipherHash, bytes }], plainRootHash }` ready for
 * `PUT /_tendril/blobs/<cipherHash>` + `chronolog.publications.<group>` publish op.
 */
export async function prepareEncryptedRelease({
  files,
  externalBlobs = [],
  entry = 'app.mjs',
  css = [],
  params,
  logId,
  group = 'default',
  epoch = 0,
  epochKey,
  commitSha,
  message,
  inlineLimit = DEFAULT_INLINE_BLOB_LIMIT,
  minBucket = MIN_PADDING_BUCKET,
}) {
  const inline = [];
  const external = [...externalBlobs];
  for (const file of files) {
    const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
    const isCode = file.path === entry || css.includes(file.path) || /\.(?:m?js|css|json|html)$/iu.test(file.path);
    if (!isCode && bytes.byteLength > inlineLimit) {
      external.push({ path: file.path, bytes, type: file.type });
    } else {
      inline.push({ path: file.path, bytes, type: file.type });
    }
  }
  const packed = await packEncryptedBundle(inline, { minBucket });
  const encryptedBundle = await encryptPrivateBlob({
    bytes: packed.bytes,
    epochKey,
    logId,
    group,
    epoch,
    plainHash: packed.plainRootHash,
  });

  const uploads = [{ cipherHash: encryptedBundle.cipherHash, bytes: encryptedBundle.ciphertext }];
  const blobs = {};
  for (const item of external) {
    const bytes = item.bytes instanceof Uint8Array ? item.bytes : new Uint8Array(item.bytes);
    const enc = await encryptPrivateBlob({
      bytes,
      epochKey,
      logId,
      group,
      epoch,
      padBucket: minBucket,
    });
    uploads.push({ cipherHash: enc.cipherHash, bytes: enc.ciphertext });
    blobs[item.path] = {
      cipherHash: enc.cipherHash,
      cipherSize: enc.cipherSize,
      plainHash: enc.plainHash,
      plainSize: enc.plainSize,
      type: String(item.type || 'application/octet-stream'),
      nonce: enc.nonce,
      epoch: enc.epoch,
      group: enc.group,
    };
  }

  const release = {
    format: PRIVATE_RELEASE_FORMAT,
    entry,
    ...(css.length > 0 ? { css: [...css] } : {}),
    ...(params && typeof params === 'object' ? { params } : {}),
    bundle: {
      cipherHash: encryptedBundle.cipherHash,
      cipherSize: encryptedBundle.cipherSize,
      plainRootHash: packed.plainRootHash,
      nonce: encryptedBundle.nonce,
      epoch: encryptedBundle.epoch,
      group: encryptedBundle.group,
    },
    files: packed.files,
    ...(Object.keys(blobs).length > 0 ? { blobs } : {}),
    ...(typeof commitSha === 'string' ? { commitSha } : {}),
    ...(typeof message === 'string' ? { message } : {}),
  };

  return { release, uploads, plainRootHash: packed.plainRootHash };
}

/**
 * Fetch, verify, decrypt, and unpack an encrypted release using `fetchBlob(cipherHash)`.
 * Every unpacked file is verified against both the bundle header AND the signed `release.files` manifest.
 */
export async function openEncryptedRelease({ release, fetchBlob, logId, epochKey }) {
  if (release?.format !== PRIVATE_RELEASE_FORMAT || !release.bundle) {
    throw fail('private_release_invalid', 'Unsupported encrypted release format.');
  }
  const { bundle } = release;
  const ciphertext = await fetchBlob(bundle.cipherHash);
  if (!ciphertext) throw fail('private_blob_missing', `Encrypted bundle ${bundle.cipherHash} is unavailable.`);
  const plainBundle = await decryptPrivateBlob({
    ciphertext,
    epochKey,
    logId,
    group: bundle.group,
    epoch: bundle.epoch,
    plainHash: bundle.plainRootHash,
    cipherHash: bundle.cipherHash,
    nonce: bundle.nonce,
  });
  const unpacked = await unpackEncryptedBundle(plainBundle, { expectedRootHash: bundle.plainRootHash });
  const expectedByPath = new Map((release.files ?? []).map(f => [f.path, f]));
  if (expectedByPath.size !== unpacked.files.size) {
    throw fail('private_release_manifest_mismatch', 'Decrypted file count does not match signed release manifest.');
  }
  for (const [path, meta] of expectedByPath) {
    const file = unpacked.files.get(path);
    if (!file || file.sha256 !== meta.sha256 || file.bytes.byteLength !== meta.size) {
      throw fail('private_release_manifest_mismatch', `Decrypted file ${path} does not match signed release manifest.`);
    }
  }
  const blobCache = new Map();
  const readBlob = async path => {
    if (unpacked.files.has(path)) return unpacked.files.get(path);
    if (blobCache.has(path)) return blobCache.get(path);
    const meta = release.blobs?.[path];
    if (!meta) return null;
    const encBytes = await fetchBlob(meta.cipherHash);
    if (!encBytes) throw fail('private_blob_missing', `Encrypted asset ${path} (${meta.cipherHash}) is unavailable.`);
    const plain = await openPrivateBlob({ ciphertext: encBytes, epochKey, logId, meta });
    const entry = { bytes: plain, type: meta.type, sha256: meta.plainHash };
    blobCache.set(path, entry);
    return entry;
  };
  return {
    plainRootHash: unpacked.plainRootHash,
    entry: release.entry,
    css: Array.isArray(release.css) ? release.css : [],
    params: release.params ?? {},
    files: unpacked.files,
    blobs: release.blobs ?? {},
    readBlob,
  };
}

/**
 * Resolve which encrypted branch release this participant should load across all decrypted
 * `chronolog.publications.<group>` topics:
 * 1. Explicit client-only fragment branch (`#~<branch>`) if decrypted & available.
 * 2. Encrypted route matching `pk:<selfPublicKey>` (preferring non-default subgroup routes first).
 * 3. Highest-revision decrypted non-default subgroup branch (so members of a specialized group like
 *    `supervisor` land on their confidential view automatically).
 * 4. Default group's `defaultBranch` (`main`).
 */
export function resolveEncryptedBranch({ publicationsByGroup, selfPublicKey, fragmentBranch }) {
  const candidates = [];
  for (const [group, state] of Object.entries(publicationsByGroup ?? {})) {
    if (!state || typeof state !== 'object') continue;
    const branches = state.branches && typeof state.branches === 'object' ? state.branches : {};
    const routes = state.routes && typeof state.routes === 'object' ? state.routes : {};
    const defaultBranch = typeof state.defaultBranch === 'string' ? state.defaultBranch : 'main';
    for (const [name, entry] of Object.entries(branches)) {
      if (entry?.current?.release) {
        candidates.push({ group, branch: name, isDefaultGroup: group === 'default', isDefaultBranch: name === defaultBranch, record: entry.current, routes });
      }
    }
  }
  if (candidates.length === 0) return null;
  if (fragmentBranch) {
    const exact = candidates.find(c => c.branch === fragmentBranch);
    if (exact) return { ...exact, available: candidates.map(c => ({ group: c.group, branch: c.branch })) };
  }
  if (selfPublicKey) {
    const routeKey = `pk:${selfPublicKey}`;
    const routed = candidates.find(c => !c.isDefaultGroup && c.routes[routeKey] === c.branch)
      ?? candidates.find(c => c.routes[routeKey] === c.branch);
    if (routed) return { ...routed, available: candidates.map(c => ({ group: c.group, branch: c.branch })) };
  }
  const subgroup = candidates.filter(c => !c.isDefaultGroup).sort((a, b) => (b.record.authorTimestampMs ?? 0) - (a.record.authorTimestampMs ?? 0))[0];
  const def = candidates.find(c => c.isDefaultGroup && c.isDefaultBranch) ?? candidates[0];
  const chosen = subgroup ?? def;
  return { ...chosen, available: candidates.map(c => ({ group: c.group, branch: c.branch })) };
}
