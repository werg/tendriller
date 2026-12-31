// End-to-end media encryption for Cloudflare Realtime SFU calls (`media/sfu-transport.ts`).
//
// Frame layer (SFrame-style AES-256-GCM over W3C `RTCRtpScriptTransform` or Chromium Encoded Streams):
//   [unencrypted codec header (H bytes)] || [AES-GCM ciphertext + 16B tag (RBSP-escaped if H.264)] || [17B trailer]
//   Trailer layout (big-endian):
//     [0]      version  = 0x01
//     [1..4]   epoch    (uint32)
//     [5..12]  counter  (uint64, per-track monotonic)
//     [13]     headerLen H (uint8)
//     [14]     trackTag (uint8, bit 7 = H.264 Annex-B RBSP escaped)
//     [15..16] magic    = 0x53 0x46 ('SF')
//
// Unencrypted codec headers (Opus TOC 1B, VP8 10B key / 3B delta, H.264 Annex-B start code + NAL
// header) stay intact so Cloudflare Realtime SFU can route RTP packets without seeing plaintext
// media. Call ID, sender ID, epoch, counter, media kind, track tag, and the unencrypted header are
// bound into AES-GCM AAD (frame.type is intentionally NOT bound because depacketizers can differ).
// Nonces pack `(epoch: 32b, trackTag: 8b, counter: 56b) XOR ivSalt`, guaranteeing zero nonce reuse
// across concurrent audio/video/screen tracks.
//
// Key distribution layer (pure PQ ML-KEM-768 + RFC 9180 HPKE over signed Chronolog signals):
//   - Each participant generates an ephemeral per-call ML-KEM-768 wrap keypair and advertises
//     its public key in its `call` presence (`e2eeKey`).
//   - Each sender generates a random 32-byte epoch media key and seals it individually to every
//     active participant via `sealKeyEnvelope` (ML-KEM-768/HKDF-SHA256/AES-256-GCM), chunked at
//     <= 16 recipients per `call/sfu.e2ee.key` signal (stays safely under Chronolog's 60 KiB signal
//     frame cap even for 50-peer Team SFU rooms).
//   - Whenever any participant leaves, the sender immediately ratchets `epoch += 1` with a fresh
//     random 32-byte key sealed ONLY to remaining participants (forward secrecy).
//   - Late joiners or peers that missed an ephemeral key signal send `call/sfu.e2ee.want` (throttled)
//     to request a re-seal of the sender's current epoch key.
//   - Fail-closed: when `required` is true, frames without a verified key or failing authentication
//     / replay checks are dropped rather than passed through in plaintext.
import type { KeyEnvelope } from '@tendriller/core/key-envelope';

export const SFU_E2EE_ALGORITHM = 'ML-KEM-768+AES-256-GCM' as const;
export const SFU_E2EE_KEY_DOMAIN = 'chronolog-sfu-e2ee-key/v1';
const FRAME_VERSION = 1;
const FRAME_MAGIC_HI = 0x53; // 'S'
const FRAME_MAGIC_LO = 0x46; // 'F'
const TRAILER_BYTES = 17;
const GCM_TAG_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 32;
const REPLAY_WINDOW_SIZE = 512n;
const MAX_KEPT_SENDER_EPOCHS = 3;
const MAX_BOXES_PER_SIGNAL = 16;
const MISSING_KEY_THROTTLE_MS = 2_000;
const WANT_REPLY_THROTTLE_MS = 1_500;
const H264_RBSP_FLAG = 0x80;
const TRACK_TAG_MASK = 0x7f;
const MLKEM_PUBKEY_RE = /^[0-9a-f]{2368}$/u;

export type SfuMediaKind = 'audio' | 'video';
export type SfuVideoCodec = 'vp8' | 'h264' | 'vp9' | 'av1' | 'auto';

export interface SfuEncodedFrame {
  data: ArrayBuffer;
  type?: 'key' | 'delta' | 'empty' | string;
}

export interface SfuKeyRingEntry {
  readonly epoch: number;
  readonly cryptoKey: CryptoKey;
  readonly ivSalt: Uint8Array;
  readonly replay: ReplayWindow;
  replayFor(trackTag: number): ReplayWindow;
}

export interface SfuE2eeKeySignalPayload {
  readonly v: 1;
  readonly callId: string;
  readonly senderId: string;
  readonly epoch: number;
  readonly boxes: Readonly<Record<string, KeyEnvelope>>;
}

export interface SfuE2eeWantSignalPayload {
  readonly v: 1;
  readonly callId: string;
  readonly to: string;
  readonly e2eeKey: string;
}

export interface SfuE2eeStatus {
  readonly enabled: boolean;
  readonly required: boolean;
  readonly supported: boolean;
  readonly algorithm: typeof SFU_E2EE_ALGORITHM;
  readonly epoch: number;
}

export interface SfuE2eeHooks {
  readonly required: boolean;
  readonly useLegacyEncodedStreams: boolean;
  attachSender(sender: RTCRtpSender, kind: SfuMediaKind): void;
  attachReceiver(receiver: RTCRtpReceiver, peerId: string, kind: SfuMediaKind): void;
}

const enc = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
  let raw = '';
  for (const b of bytes) raw += String.fromCharCode(b);
  return btoa(raw);
}

function fromBase64(text: string): Uint8Array {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** 512-frame sliding bitmask replay detector per `(senderId, epoch, trackTag)`. */
export class ReplayWindow {
  #highest = -1n;
  #mask = 0n;

  accept(counter: bigint): boolean {
    if (counter < 0n) return false;
    if (this.#highest < 0n) {
      this.#highest = counter;
      this.#mask = 1n;
      return true;
    }
    if (counter > this.#highest) {
      const shift = counter - this.#highest;
      this.#mask = shift >= REPLAY_WINDOW_SIZE ? 1n : ((this.#mask << shift) | 1n) & ((1n << REPLAY_WINDOW_SIZE) - 1n);
      this.#highest = counter;
      return true;
    }
    const diff = this.#highest - counter;
    if (diff >= REPLAY_WINDOW_SIZE) return false;
    const bit = 1n << diff;
    if ((this.#mask & bit) !== 0n) return false;
    this.#mask |= bit;
    return true;
  }
}

/** Insert H.264 RBSP emulation-prevention bytes (`00 00 03`) so ciphertext never triggers Annex-B start codes. */
export function escapeAnnexB(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  let zeros = 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i]!;
    if (zeros === 2 && b <= 3) {
      out.push(3);
      zeros = 0;
    }
    out.push(b);
    zeros = b === 0 ? Math.min(2, zeros + 1) : 0;
  }
  return new Uint8Array(out);
}

/** Remove H.264 RBSP emulation-prevention bytes (`00 00 03`) before AES-GCM decryption. */
export function unescapeAnnexB(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  let zeros = 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i]!;
    if (zeros === 2 && b === 3) {
      zeros = 0;
      continue;
    }
    out.push(b);
    zeros = b === 0 ? Math.min(2, zeros + 1) : 0;
  }
  return new Uint8Array(out);
}

/** Detect the active video codec of an `RTCRtpSender` from its negotiated parameters. */
export function detectVideoCodec(sender: RTCRtpSender | null | undefined): SfuVideoCodec {
  try {
    const mime = sender?.getParameters?.()?.codecs?.[0]?.mimeType?.toLowerCase() ?? '';
    if (mime.includes('vp8')) return 'vp8';
    if (mime.includes('vp9')) return 'vp9';
    if (mime.includes('av1')) return 'av1';
    if (mime.includes('h264')) return 'h264';
  } catch { /* ignore */ }
  return 'auto';
}

/**
 * Determine how many leading codec header bytes stay unencrypted so an SFU can depacketize and
 * forward RTP payloads without inspecting plaintext media.
 */
export function unencryptedHeaderLength(
  kind: SfuMediaKind,
  frameType: string | undefined,
  payload: Uint8Array,
  codec: SfuVideoCodec = 'auto',
): number {
  const len = payload.byteLength;
  if (len === 0) return 0;
  if (kind === 'audio') {
    // Opus: preserve 1-byte TOC header when payload has audio bytes beyond TOC
    return len > 1 ? 1 : 0;
  }
  if (codec === 'vp9' || codec === 'av1') return 0;
  // Detect H.264 Annex-B start code (`00 00 01` or `00 00 00 01`) + 1-byte NAL header
  const isAnnexB4 = len >= 5 && payload[0] === 0 && payload[1] === 0 && payload[2] === 0 && payload[3] === 1;
  const isAnnexB3 = len >= 4 && payload[0] === 0 && payload[1] === 0 && payload[2] === 1;
  if (codec === 'h264' || (codec === 'auto' && (isAnnexB4 || isAnnexB3))) {
    if (isAnnexB4) return Math.min(5, len);
    if (isAnnexB3) return Math.min(4, len);
    return Math.min(1, len);
  }
  if (codec === 'vp8' || codec === 'auto') {
    // Standard WebRTC SFrame VP8 header preservation: 10B for keyframes, 3B for delta frames
    const want = frameType === 'key' ? 10 : 3;
    return len > want ? want : 0;
  }
  return 0;
}

/** Derive AES-256-GCM CryptoKey + 12-byte IV base salt from a 32-byte raw epoch key. */
export async function deriveSfuEpochMaterial(
  rawKey: Uint8Array,
  callId: string,
  senderId: string,
  epoch: number,
): Promise<SfuKeyRingEntry> {
  if (!(rawKey instanceof Uint8Array) || rawKey.byteLength !== KEY_BYTES) {
    throw new TypeError('SFU E2EE epoch key must be 32 bytes');
  }
  if (!Number.isSafeInteger(epoch) || epoch < 1 || epoch > 0xffff_ffff) {
    throw new RangeError('SFU E2EE epoch must be a positive uint32');
  }
  const base = await crypto.subtle.importKey('raw', rawKey as Uint8Array<ArrayBuffer>, 'HKDF', false, ['deriveBits']);
  const salt = enc.encode('chronolog-sfu-e2ee-salt/v1');
  const info = enc.encode(`chronolog-sfu-e2ee/v1:${callId}:${senderId}:${epoch}`);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, base, (KEY_BYTES + IV_BYTES) * 8));
  const keyBytes = bits.subarray(0, KEY_BYTES);
  const ivSalt = bits.slice(KEY_BYTES, KEY_BYTES + IV_BYTES);
  const cryptoKey = await crypto.subtle.importKey('raw', keyBytes as Uint8Array<ArrayBuffer>, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  bits.fill(0);
  const replays = new Map<number, ReplayWindow>();
  const defaultReplay = new ReplayWindow();
  replays.set(0, defaultReplay);
  return {
    epoch,
    cryptoKey,
    ivSalt,
    replay: defaultReplay,
    replayFor(trackTag: number): ReplayWindow {
      const id = trackTag & TRACK_TAG_MASK;
      let win = replays.get(id);
      if (!win) replays.set(id, win = new ReplayWindow());
      return win;
    },
  };
}

/** Build a non-colliding 96-bit AES-GCM IV from `(epoch: 32b, trackTag: 8b, counter: 56b) XOR ivSalt`. */
function buildIv(ivSalt: Uint8Array, epoch: number, trackTag: number, counter: bigint): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(IV_BYTES);
  const view = new DataView(iv.buffer);
  view.setUint32(0, epoch >>> 0, false);
  // Pack trackTag into byte 4 and the 56-bit frame counter into bytes 5..11
  view.setBigUint64(4, (BigInt(trackTag & TRACK_TAG_MASK) << 56n) | (counter & 0x00ff_ffff_ffff_ffffn), false);
  for (let i = 0; i < IV_BYTES; i++) iv[i] = iv[i]! ^ ivSalt[i]!;
  return iv;
}

function buildAad(
  callId: string,
  senderId: string,
  epoch: number,
  counter: bigint,
  kind: SfuMediaKind,
  trackTag: number,
  header: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const meta = enc.encode(`chronolog-sfu-e2ee/v1\0${callId}\0${senderId}\0${epoch}\0${counter}\0${kind}\0${trackTag & TRACK_TAG_MASK}\0`);
  const aad = new Uint8Array(meta.byteLength + header.byteLength);
  aad.set(meta, 0);
  aad.set(header, meta.byteLength);
  return aad;
}

/** Encrypt one encoded media frame payload in SFrame-style AES-256-GCM format. */
export async function encryptSfuFrame(
  material: SfuKeyRingEntry,
  payload: Uint8Array,
  {
    callId,
    senderId,
    counter,
    kind,
    trackTag = 0,
    frameType,
    codec = 'auto',
  }: {
    callId: string;
    senderId: string;
    counter: bigint;
    kind: SfuMediaKind;
    trackTag?: number;
    frameType?: string;
    codec?: SfuVideoCodec;
  },
): Promise<Uint8Array<ArrayBuffer>> {
  const tag = trackTag & TRACK_TAG_MASK;
  const headerLen = Math.min(255, unencryptedHeaderLength(kind, frameType, payload, codec));
  const isH264 = kind === 'video' && (codec === 'h264' || (codec === 'auto' && headerLen >= 4 && payload[0] === 0 && payload[1] === 0 && (payload[2] === 1 || (payload[2] === 0 && payload[3] === 1))));
  const header = payload.subarray(0, headerLen);
  const body = payload.subarray(headerLen);
  const iv = buildIv(material.ivSalt, material.epoch, tag, counter);
  const aad = buildAad(callId, senderId, material.epoch, counter, kind, tag, header);
  const rawCipher = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad, tagLength: GCM_TAG_BYTES * 8 },
    material.cryptoKey,
    body as Uint8Array<ArrayBuffer>,
  ));
  const cipher = isH264 ? escapeAnnexB(rawCipher) : rawCipher;
  const out = new Uint8Array(headerLen + cipher.byteLength + TRAILER_BYTES);
  out.set(header, 0);
  out.set(cipher, headerLen);
  const trailerOffset = headerLen + cipher.byteLength;
  const view = new DataView(out.buffer, trailerOffset, TRAILER_BYTES);
  view.setUint8(0, FRAME_VERSION);
  view.setUint32(1, material.epoch >>> 0, false);
  view.setBigUint64(5, counter, false);
  view.setUint8(13, headerLen);
  view.setUint8(14, tag | (isH264 ? H264_RBSP_FLAG : 0));
  view.setUint8(15, FRAME_MAGIC_HI);
  view.setUint8(16, FRAME_MAGIC_LO);
  return out;
}

/** Decrypt and authenticate one SFrame-style AES-256-GCM media frame. Returns null on auth/format/replay failure. */
export async function decryptSfuFrame(
  lookupEpoch: (epoch: number) => SfuKeyRingEntry | undefined,
  frameBytes: Uint8Array,
  {
    callId,
    senderId,
    kind,
  }: {
    callId: string;
    senderId: string;
    kind: SfuMediaKind;
    frameType?: string;
  },
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (frameBytes.byteLength < TRAILER_BYTES + GCM_TAG_BYTES) return null;
  const trailerOffset = frameBytes.byteLength - TRAILER_BYTES;
  const view = new DataView(frameBytes.buffer, frameBytes.byteOffset + trailerOffset, TRAILER_BYTES);
  if (view.getUint8(0) !== FRAME_VERSION || view.getUint8(15) !== FRAME_MAGIC_HI || view.getUint8(16) !== FRAME_MAGIC_LO) {
    return null;
  }
  const epoch = view.getUint32(1, false);
  const counter = view.getBigUint64(5, false);
  const headerLen = view.getUint8(13);
  const tagByte = view.getUint8(14);
  const trackTag = tagByte & TRACK_TAG_MASK;
  const isH264 = (tagByte & H264_RBSP_FLAG) !== 0;
  if (headerLen > trailerOffset - GCM_TAG_BYTES) return null;
  const material = lookupEpoch(epoch);
  if (!material) return null;
  const header = frameBytes.subarray(0, headerLen);
  const wireCipher = frameBytes.subarray(headerLen, trailerOffset);
  const cipher = isH264 ? unescapeAnnexB(wireCipher) : wireCipher;
  if (cipher.byteLength < GCM_TAG_BYTES) return null;
  const iv = buildIv(material.ivSalt, epoch, trackTag, counter);
  const aad = buildAad(callId, senderId, epoch, counter, kind, trackTag, header);
  let plainBody: Uint8Array;
  try {
    plainBody = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: GCM_TAG_BYTES * 8 },
      material.cryptoKey,
      cipher as Uint8Array<ArrayBuffer>,
    ));
  } catch {
    return null;
  }
  // Only advance replay window after GCM authentication succeeds (prevents forged-counter DoS)
  if (!material.replayFor(trackTag).accept(counter)) return null;
  const out = new Uint8Array(headerLen + plainBody.byteLength);
  out.set(header, 0);
  out.set(plainBody, headerLen);
  return out;
}

/** Check whether the current runtime supports WebRTC Encoded Streams or `RTCRtpScriptTransform` for E2EE media transforms. */
export function supportsSfuE2ee(): { readonly supported: boolean; readonly legacyEncodedStreams: boolean; readonly scriptTransform: boolean } {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    return { supported: false, legacyEncodedStreams: false, scriptTransform: false };
  }
  const senderProto = typeof globalThis.RTCRtpSender === 'function' ? globalThis.RTCRtpSender.prototype as unknown as Record<string, unknown> : null;
  const legacyEncodedStreams = Boolean(senderProto && typeof senderProto.createEncodedStreams === 'function');
  const scriptTransform = typeof (globalThis as Record<string, unknown>).RTCRtpScriptTransform === 'function' && typeof Worker === 'function';
  return { supported: legacyEncodedStreams || scriptTransform, legacyEncodedStreams, scriptTransform };
}

export interface SfuKeyManagerOptions {
  readonly callId: string;
  readonly selfKey: string;
  readonly required: boolean;
  readonly sendKeySignal: (payload: SfuE2eeKeySignalPayload) => Promise<unknown>;
  readonly sendWantSignal?: (payload: SfuE2eeWantSignalPayload) => Promise<unknown>;
  readonly onEpochChange?: (epoch: number) => void;
  /** Optional explicit URL for the `RTCRtpScriptTransform` worker module (defaults to sibling `kit-media-sfu-e2ee-worker.mjs`). */
  readonly workerUrl?: string | URL | null;
}

export type SfuKeyManager = ReturnType<typeof createSfuKeyManager>;

/**
 * Per-call PQ ML-KEM-768 key manager for SFU E2EE:
 * - Generates an ephemeral ML-KEM-768 wrap keypair for receiving remote sender keys.
 * - Generates a random 32-byte AES-256-GCM media key per sender epoch and seals it individually
 *   to every active participant's ML-KEM-768 public key over Chronolog signed signals (chunked <= 16).
 * - Ratchets epoch forward immediately whenever any participant leaves (forward secrecy).
 * - Supports both W3C `RTCRtpScriptTransform` (Safari/Firefox/Chrome) and legacy `createEncodedStreams`.
 */
export function createSfuKeyManager({
  callId,
  selfKey,
  required,
  sendKeySignal,
  sendWantSignal,
  onEpochChange,
  workerUrl,
}: SfuKeyManagerOptions) {
  let wrapPublicKeyHex: string | null = null;
  let wrapSecretKey: Uint8Array | null = null;
  let senderRawKey: Uint8Array | null = null;
  let senderMaterial: SfuKeyRingEntry | null = null;
  let senderEpoch = 0;
  let nextVideoTrackTag = 1;
  const senderCounters = new Map<number, bigint>();
  let disposed = false;

  /** Active recipients we last sealed for: peerId -> e2eeKeyHex. */
  const activeRecipients = new Map<string, string>();
  /** Remote sender keys: senderId -> Map<epoch, SfuKeyRingEntry>. */
  const remoteKeys = new Map<string, Map<number, SfuKeyRingEntry>>();
  /** Raw remote keys kept only while a Worker is not yet started? Never keep raw keys; push directly to Worker on arrival. */
  const lastWantSent = new Map<string, number>();
  const lastWantReplied = new Map<string, number>();

  const caps = supportsSfuE2ee();
  const resolveWorkerUrl = (): string | URL | null => {
    if (workerUrl !== undefined) return workerUrl;
    try {
      const url = import.meta.url;
      if (url && /^https?:/u.test(url)) {
        const file = url.endsWith('.ts') ? './sfu-e2ee-worker.ts' : './kit-media-sfu-e2ee-worker.mjs';
        return new URL(file, url);
      }
    } catch { /* non-URL module loader */ }
    return null;
  };
  const resolvedWorkerUrl = resolveWorkerUrl();
  const useScriptTransform = caps.scriptTransform && resolvedWorkerUrl !== null;
  const useLegacyEncodedStreams = !useScriptTransform && caps.legacyEncodedStreams;
  let worker: Worker | null = null;

  function requestMissingKey(peerId: string): void {
    if (disposed || !sendWantSignal || !wrapPublicKeyHex || peerId === selfKey) return;
    const now = Date.now();
    if (now - (lastWantSent.get(peerId) ?? 0) < MISSING_KEY_THROTTLE_MS) return;
    lastWantSent.set(peerId, now);
    void sendWantSignal({ v: 1, callId, to: peerId, e2eeKey: wrapPublicKeyHex }).catch(() => {});
  }

  function ensureWorker(): Worker | null {
    if (!useScriptTransform || disposed || !resolvedWorkerUrl) return null;
    if (worker) return worker;
    const w = new Worker(resolvedWorkerUrl, { type: 'module' });
    w.addEventListener('message', (event: MessageEvent<{ type?: string; peerId?: string }>) => {
      if (event.data?.type === 'missingKey' && typeof event.data.peerId === 'string') {
        requestMissingKey(event.data.peerId);
      }
    });
    if (senderRawKey && senderEpoch >= 1) {
      const copy = senderRawKey.slice();
      w.postMessage({ type: 'setSenderKey', callId, selfKey, epoch: senderEpoch, rawKey: copy.buffer }, [copy.buffer]);
    }
    worker = w;
    return w;
  }

  let readyPromise: Promise<string> | null = null;
  let serial: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = serial.then(fn, fn);
    serial = next.then(() => {}, () => {});
    return next;
  };

  async function rotateOwnEpoch(): Promise<void> {
    if (senderRawKey) senderRawKey.fill(0);
    const nextRaw = new Uint8Array(KEY_BYTES);
    crypto.getRandomValues(nextRaw);
    senderEpoch += 1;
    senderCounters.clear();
    senderRawKey = nextRaw;
    senderMaterial = await deriveSfuEpochMaterial(nextRaw, callId, selfKey, senderEpoch);
    if (worker) {
      const copy = nextRaw.slice();
      worker.postMessage({ type: 'setSenderKey', callId, selfKey, epoch: senderEpoch, rawKey: copy.buffer }, [copy.buffer]);
    }
    onEpochChange?.(senderEpoch);
  }

  async function distributeTo(targets: ReadonlyArray<readonly [peerId: string, pubKeyHex: string]>): Promise<void> {
    if (disposed || !senderRawKey || senderEpoch < 1 || targets.length === 0) return;
    const validTargets = targets.filter(([, pubKeyHex]) => MLKEM_PUBKEY_RE.test(pubKeyHex));
    if (validTargets.length === 0) return;
    const { sealKeyEnvelope } = await import('@tendriller/core/key-envelope');
    const keyBase64 = toBase64(senderRawKey);
    // Chunk into batches of <= 16 recipients so each `call/sfu.e2ee.key` signal stays well under 60 KiB.
    for (let offset = 0; offset < validTargets.length; offset += MAX_BOXES_PER_SIGNAL) {
      const slice = validTargets.slice(offset, offset + MAX_BOXES_PER_SIGNAL);
      const boxes: Record<string, KeyEnvelope> = {};
      for (const [peerId, pubKeyHex] of slice) {
        boxes[peerId] = await sealKeyEnvelope(
          pubKeyHex,
          { callId, senderId: selfKey, epoch: senderEpoch, keyBase64 },
          SFU_E2EE_KEY_DOMAIN,
          `${callId}:${selfKey}:${peerId}:${senderEpoch}`,
        );
      }
      if (Object.keys(boxes).length > 0) {
        await sendKeySignal({ v: 1, callId, senderId: selfKey, epoch: senderEpoch, boxes });
      }
    }
  }

  const init = (): Promise<string> => readyPromise ??= (async () => {
    const { createEphemeralWrapKeyPair } = await import('@tendriller/core/key-envelope');
    const pair = await createEphemeralWrapKeyPair();
    wrapPublicKeyHex = pair.publicKeyHex;
    wrapSecretKey = pair.secretKey;
    // Start the RTCRtpScriptTransform Worker before key exchange so remote keys never race track attachment.
    ensureWorker();
    await rotateOwnEpoch();
    return wrapPublicKeyHex;
  })();

  /** Reconcile active call participants: ratchet epoch on departure, seal current epoch for newcomers. */
  const syncParticipants = (list: readonly { readonly peerId: string; readonly e2eeKey?: string | null }[]): Promise<void> =>
    enqueue(async () => {
      if (disposed) return;
      await init();
      const next = new Map<string, string>();
      for (const p of list) {
        if (p.peerId === selfKey) continue;
        if (typeof p.e2eeKey === 'string' && MLKEM_PUBKEY_RE.test(p.e2eeKey)) {
          next.set(p.peerId, p.e2eeKey);
        }
      }
      let departed = false;
      for (const [peerId, prevKey] of activeRecipients) {
        if (!next.has(peerId) || next.get(peerId) !== prevKey) {
          departed = true;
          break;
        }
      }
      const newcomers: [string, string][] = [];
      for (const [peerId, keyHex] of next) {
        if (activeRecipients.get(peerId) !== keyHex) newcomers.push([peerId, keyHex]);
      }
      activeRecipients.clear();
      for (const [peerId, keyHex] of next) activeRecipients.set(peerId, keyHex);
      if (departed) {
        // Forward secrecy: rotate our sender key and redistribute ONLY to remaining active participants
        await rotateOwnEpoch();
        await distributeTo([...activeRecipients.entries()]);
      } else if (newcomers.length > 0) {
        await distributeTo(newcomers);
      }
    });

  /** Handle a `call/sfu.e2ee.want` key re-request from a peer that missed our ephemeral key signal. */
  const handleKeyWant = (authorId: string, rawPayload: unknown): Promise<boolean> =>
    enqueue(async () => {
      if (disposed || !rawPayload || typeof rawPayload !== 'object' || authorId === selfKey) return false;
      const payload = rawPayload as Partial<SfuE2eeWantSignalPayload>;
      if (payload.v !== 1 || payload.callId !== callId || payload.to !== selfKey) return false;
      const pubKeyHex = activeRecipients.get(authorId) ?? (typeof payload.e2eeKey === 'string' ? payload.e2eeKey : '');
      if (!MLKEM_PUBKEY_RE.test(pubKeyHex)) return false;
      const now = Date.now();
      if (now - (lastWantReplied.get(authorId) ?? 0) < WANT_REPLY_THROTTLE_MS) return false;
      lastWantReplied.set(authorId, now);
      await init();
      activeRecipients.set(authorId, pubKeyHex);
      await distributeTo([[authorId, pubKeyHex]]);
      return true;
    });

  /** Handle an authenticated `call/sfu.e2ee.key` signal from `authorId`. */
  const handleKeySignal = async (authorId: string, rawPayload: unknown): Promise<boolean> => {
    if (disposed || !rawPayload || typeof rawPayload !== 'object') return false;
    await init();
    if (!wrapSecretKey || !wrapPublicKeyHex) return false;
    const payload = rawPayload as Partial<SfuE2eeKeySignalPayload>;
    if (payload.v !== 1 || payload.callId !== callId || typeof payload.senderId !== 'string' || payload.senderId !== authorId) {
      return false;
    }
    if (!Number.isSafeInteger(payload.epoch) || (payload.epoch as number) < 1 || !payload.boxes || typeof payload.boxes !== 'object') {
      return false;
    }
    const box = Object.hasOwn(payload.boxes, selfKey) ? payload.boxes[selfKey] : undefined;
    if (!box) return false;
    const { openKeyEnvelope } = await import('@tendriller/core/key-envelope');
    let opened: unknown;
    try {
      opened = await openKeyEnvelope(
        wrapSecretKey,
        wrapPublicKeyHex,
        box,
        SFU_E2EE_KEY_DOMAIN,
        `${callId}:${authorId}:${selfKey}:${payload.epoch}`,
      );
    } catch {
      return false;
    }
    if (!opened || typeof opened !== 'object') return false;
    const rec = opened as { callId?: unknown; senderId?: unknown; epoch?: unknown; keyBase64?: unknown };
    if (rec.callId !== callId || rec.senderId !== authorId || rec.epoch !== payload.epoch || typeof rec.keyBase64 !== 'string') {
      return false;
    }
    let rawKey: Uint8Array;
    try { rawKey = fromBase64(rec.keyBase64); }
    catch { return false; }
    try {
      if (rawKey.byteLength !== KEY_BYTES) return false;
      const epoch = payload.epoch as number;
      const w = worker ?? ensureWorker();
      if (w) {
        const copy = rawKey.slice();
        w.postMessage({ type: 'setRemoteKey', callId, peerId: authorId, epoch, rawKey: copy.buffer }, [copy.buffer]);
      }
      const material = await deriveSfuEpochMaterial(rawKey, callId, authorId, epoch);
      let ring = remoteKeys.get(authorId);
      if (!ring) remoteKeys.set(authorId, ring = new Map());
      ring.set(material.epoch, material);
      if (ring.size > MAX_KEPT_SENDER_EPOCHS) {
        const oldest = [...ring.keys()].sort((a, b) => a - b).slice(0, ring.size - MAX_KEPT_SENDER_EPOCHS);
        for (const oldEpoch of oldest) ring.delete(oldEpoch);
      }
      return true;
    } finally {
      rawKey.fill(0);
    }
  };

  const encryptOutbound = async (
    frame: SfuEncodedFrame,
    kind: SfuMediaKind,
    { trackTag = kind === 'audio' ? 0 : 1, codec = 'auto' }: { trackTag?: number; codec?: SfuVideoCodec } = {},
  ): Promise<boolean> => {
    const material = senderMaterial;
    if (!material) return !required;
    const tag = trackTag & TRACK_TAG_MASK;
    const counter = (senderCounters.get(tag) ?? 0n) + 1n;
    senderCounters.set(tag, counter);
    const encrypted = await encryptSfuFrame(material, new Uint8Array(frame.data), {
      callId,
      senderId: selfKey,
      counter,
      kind,
      trackTag: tag,
      frameType: frame.type,
      codec,
    });
    frame.data = encrypted.buffer;
    return true;
  };

  const decryptInbound = async (peerId: string, frame: SfuEncodedFrame, kind: SfuMediaKind): Promise<boolean> => {
    const ring = remoteKeys.get(peerId);
    if (!ring) {
      requestMissingKey(peerId);
      return false;
    }
    const plain = await decryptSfuFrame(epoch => ring.get(epoch), new Uint8Array(frame.data), {
      callId,
      senderId: peerId,
      kind,
    });
    if (plain === null) {
      requestMissingKey(peerId);
      return false;
    }
    frame.data = plain.buffer;
    return true;
  };

  const attachSender = (sender: RTCRtpSender, kind: SfuMediaKind): void => {
    const trackTag = kind === 'audio' ? 0 : (nextVideoTrackTag++ & TRACK_TAG_MASK) || 1;
    const codec: SfuVideoCodec = kind === 'video' ? detectVideoCodec(sender) : 'auto';
    if (useScriptTransform) {
      const w = ensureWorker();
      const ScriptTransform = (globalThis as unknown as { RTCRtpScriptTransform?: new (worker: Worker, options: unknown) => unknown }).RTCRtpScriptTransform;
      if (w && ScriptTransform) {
        (sender as unknown as { transform?: unknown }).transform = new ScriptTransform(w, {
          operation: 'encrypt',
          callId,
          peerId: selfKey,
          kind,
          trackTag,
          codec,
          required,
        });
        return;
      }
    }
    const s = sender as unknown as {
      createEncodedStreams?: () => { readable: ReadableStream<SfuEncodedFrame>; writable: WritableStream<SfuEncodedFrame> };
    };
    if (typeof s.createEncodedStreams !== 'function') {
      if (required) throw new Error('SFU_E2EE_UNSUPPORTED: browser lacks RTCRtpSender encoded streams');
      return;
    }
    const { readable, writable } = s.createEncodedStreams();
    const transform = new TransformStream<SfuEncodedFrame, SfuEncodedFrame>({
      async transform(frame, controller) {
        try {
          const liveCodec = kind === 'video' && codec === 'auto' ? detectVideoCodec(sender) : codec;
          if (await encryptOutbound(frame, kind, { trackTag, codec: liveCodec })) controller.enqueue(frame);
        } catch {
          if (!required) controller.enqueue(frame);
        }
      },
    });
    void readable.pipeThrough(transform).pipeTo(writable).catch(() => {});
  };

  const attachReceiver = (receiver: RTCRtpReceiver, peerId: string, kind: SfuMediaKind): void => {
    if (useScriptTransform) {
      const w = ensureWorker();
      const ScriptTransform = (globalThis as unknown as { RTCRtpScriptTransform?: new (worker: Worker, options: unknown) => unknown }).RTCRtpScriptTransform;
      if (w && ScriptTransform) {
        (receiver as unknown as { transform?: unknown }).transform = new ScriptTransform(w, {
          operation: 'decrypt',
          callId,
          peerId,
          kind,
          trackTag: 0,
          required,
        });
        return;
      }
    }
    const r = receiver as unknown as {
      createEncodedStreams?: () => { readable: ReadableStream<SfuEncodedFrame>; writable: WritableStream<SfuEncodedFrame> };
    };
    if (typeof r.createEncodedStreams !== 'function') {
      if (required) throw new Error('SFU_E2EE_UNSUPPORTED: browser lacks RTCRtpReceiver encoded streams');
      return;
    }
    const { readable, writable } = r.createEncodedStreams();
    const transform = new TransformStream<SfuEncodedFrame, SfuEncodedFrame>({
      async transform(frame, controller) {
        try {
          if (await decryptInbound(peerId, frame, kind)) controller.enqueue(frame);
        } catch {
          // Fail closed: drop undecryptable / tampered / replayed frames
        }
      },
    });
    void readable.pipeThrough(transform).pipeTo(writable).catch(() => {});
  };

  return Object.freeze({
    init,
    publicKeyHex: () => wrapPublicKeyHex,
    epoch: () => senderEpoch,
    syncParticipants,
    handleKeySignal,
    handleKeyWant,
    encryptOutbound,
    decryptInbound,
    hooks: Object.freeze<SfuE2eeHooks>({
      required,
      useLegacyEncodedStreams,
      attachSender,
      attachReceiver,
    }),
    dispose() {
      disposed = true;
      if (senderRawKey) { senderRawKey.fill(0); senderRawKey = null; }
      if (wrapSecretKey) { wrapSecretKey.fill(0); wrapSecretKey = null; }
      senderMaterial = null;
      senderCounters.clear();
      activeRecipients.clear();
      remoteKeys.clear();
      lastWantSent.clear();
      lastWantReplied.clear();
      if (worker) {
        try { worker.postMessage({ type: 'clear' }); } catch {}
        try { worker.terminate(); } catch {}
        worker = null;
      }
    },
  });
}
