// End-to-end media encryption for Cloudflare Realtime SFU calls (`media/sfu-transport.ts`).
//
// Frame layer (SFrame-style AES-256-GCM over W3C `RTCRtpScriptTransform` or Chromium Encoded Streams):
//   [unencrypted codec header (H bytes)] || [AES-GCM ciphertext + 16B tag] || [17B trailer]
//   (of an H.264 frame, everything after the header is RBSP-escaped, the trailer too: its epoch and
//   counter are mostly zeros, which read as start codes)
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
//   - Each participant generates an ephemeral per-call ML-KEM-768 wrap keypair. Its public key (1184
//     bytes) is larger than a whole presence state (1 KiB), so it travels in signals, whose author is
//     verified: in a `call/sfu.e2ee.want` to everyone when the device starts, and in every key signal.
//   - Each sender generates a random 32-byte epoch media key and seals it individually to every
//     active participant via `sealKeyEnvelope` (ML-KEM-768/HKDF-SHA256/AES-256-GCM), chunked at
//     <= 16 recipients per `call/sfu.e2ee.key` signal (stays safely under Chronolog's 60 KiB signal
//     frame cap even for 50-peer Team SFU rooms).
//   - Only who is in the call (`syncParticipants`) is ever sealed a key. Whenever one leaves, the
//     sender moves to a fresh random 32-byte key of the next epoch, sealed only to who remains.
//   - A receiver that misses a key says so with a `call/sfu.e2ee.want` addressed to the sender.
//   - Fail-closed: frames without a verified key or failing authentication / replay checks are
//     dropped, and nothing is sent in plaintext.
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
const MAX_WRAP_KEYS = 128;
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
  /** The next frame counter of a track: counters live and die with the key, so no nonce repeats. */
  nextCounter(trackTag: number): bigint;
  replayFor(trackTag: number): ReplayWindow;
}

export interface SfuE2eeKeySignalPayload {
  readonly v: 1;
  readonly callId: string;
  readonly senderId: string;
  readonly epoch: number;
  /** The sender's own wrap key: who learns it here seals its key in return. */
  readonly e2eeKey: string;
  readonly boxes: Readonly<Record<string, KeyEnvelope>>;
}

export interface SfuE2eeWantSignalPayload {
  readonly v: 1;
  readonly callId: string;
  /** The sender whose key is missing; null asks everyone in the call (a device that starts). */
  readonly to: string | null;
  readonly e2eeKey: string;
}

export interface SfuE2eeStatus {
  readonly enabled: boolean;
  readonly supported: boolean;
  readonly algorithm: typeof SFU_E2EE_ALGORITHM;
  readonly epoch: number;
}

export interface SfuE2eeHooks {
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
  const counters = new Map<number, bigint>();
  return {
    epoch,
    cryptoKey,
    ivSalt,
    nextCounter(trackTag: number): bigint {
      const id = trackTag & TRACK_TAG_MASK;
      const next = (counters.get(id) ?? 0n) + 1n;
      counters.set(id, next);
      return next;
    },
    replayFor(trackTag: number): ReplayWindow {
      const id = trackTag & TRACK_TAG_MASK;
      let win = replays.get(id);
      if (!win) replays.set(id, win = new ReplayWindow());
      return win;
    },
  };
}

/**
 * Keep a sender's `material`, and of its epochs the last few that arrived. A sender that joins again
 * starts over at epoch 1, so the newest is the last to arrive, not the highest. A key sent again
 * keeps the replay windows of the first.
 */
export function keepSenderEpoch(ring: Map<number, SfuKeyRingEntry>, material: SfuKeyRingEntry): void {
  const held = ring.get(material.epoch);
  const same = held !== undefined && held.ivSalt.every((byte, i) => byte === material.ivSalt[i]);
  ring.delete(material.epoch);
  ring.set(material.epoch, same ? held : material);
  while (ring.size > MAX_KEPT_SENDER_EPOCHS) ring.delete(ring.keys().next().value!);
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
  const sealed = new Uint8Array(rawCipher.byteLength + TRAILER_BYTES);
  sealed.set(rawCipher, 0);
  const view = new DataView(sealed.buffer, rawCipher.byteLength, TRAILER_BYTES);
  view.setUint8(0, FRAME_VERSION);
  view.setUint32(1, material.epoch >>> 0, false);
  view.setBigUint64(5, counter, false);
  view.setUint8(13, headerLen);
  view.setUint8(14, tag | (isH264 ? H264_RBSP_FLAG : 0));
  view.setUint8(15, FRAME_MAGIC_HI);
  view.setUint8(16, FRAME_MAGIC_LO);
  const tail = isH264 ? escapeAnnexB(sealed) : sealed;
  const out = new Uint8Array(headerLen + tail.byteLength);
  out.set(header, 0);
  out.set(tail, headerLen);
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
  // The last four bytes (header length, track tag, magic) read the same escaped or not
  const end = frameBytes.byteLength;
  if (frameBytes[end - 2] !== FRAME_MAGIC_HI || frameBytes[end - 1] !== FRAME_MAGIC_LO) return null;
  const headerLen = frameBytes[end - 4]!;
  const tagByte = frameBytes[end - 3]!;
  const trackTag = tagByte & TRACK_TAG_MASK;
  if (headerLen > end - TRAILER_BYTES - GCM_TAG_BYTES) return null;
  const header = frameBytes.subarray(0, headerLen);
  const wire = frameBytes.subarray(headerLen);
  const sealed = (tagByte & H264_RBSP_FLAG) !== 0 ? unescapeAnnexB(wire) : wire;
  const trailerOffset = sealed.byteLength - TRAILER_BYTES;
  if (trailerOffset < GCM_TAG_BYTES) return null;
  const view = new DataView(sealed.buffer, sealed.byteOffset + trailerOffset, TRAILER_BYTES);
  if (view.getUint8(0) !== FRAME_VERSION) return null;
  const epoch = view.getUint32(1, false);
  const counter = view.getBigUint64(5, false);
  const material = lookupEpoch(epoch);
  if (!material) return null;
  const cipher = sealed.subarray(0, trailerOffset);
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

/**
 * Where the page serves the transform Worker. This code may run from a chunk of the SDK, from the
 * static host or from a page's own bundle, and a Worker must come from the page's own origin.
 */
export function sfuE2eeWorkerUrl(moduleUrl: string, origin: string | undefined): URL | null {
  if (!origin || !/^https?:/u.test(origin) || !/^https?:/u.test(moduleUrl)) return null;
  if (moduleUrl.endsWith('.ts')) return new URL('./sfu-e2ee-worker.ts', moduleUrl);
  const sdk = /^\/_tendril\/(?:runtime\/[^/]+\/)?sdk\//u.exec(new URL(moduleUrl).pathname)?.[0] ?? '/_tendril/sdk/';
  return new URL(`${sdk}kit-media-sfu-e2ee-worker.mjs`, origin);
}

export interface SfuKeyManagerOptions {
  readonly callId: string;
  readonly selfKey: string;
  readonly sendKeySignal: (payload: SfuE2eeKeySignalPayload) => Promise<unknown>;
  readonly sendWantSignal: (payload: SfuE2eeWantSignalPayload) => Promise<unknown>;
  readonly onEpochChange?: (epoch: number) => void;
  /** The transform Worker did not load or broke: no media goes in or out any more. */
  readonly onFailed?: () => void;
  /** Optional explicit URL for the `RTCRtpScriptTransform` worker module (`sfuE2eeWorkerUrl` by default). */
  readonly workerUrl?: string | URL | null;
}

export type SfuKeyManager = ReturnType<typeof createSfuKeyManager>;

/**
 * Per-call PQ ML-KEM-768 key manager for SFU E2EE (the key distribution layer above): this device's
 * wrap keypair and sender epochs, the keys of the others, and the transforms of senders and
 * receivers, as W3C `RTCRtpScriptTransform` or legacy `createEncodedStreams`.
 */
export function createSfuKeyManager({
  callId,
  selfKey,
  sendKeySignal,
  sendWantSignal,
  onEpochChange,
  onFailed,
  workerUrl,
}: SfuKeyManagerOptions) {
  let wrapPublicKeyHex: string | null = null;
  let wrapSecretKey: Uint8Array | null = null;
  let senderRawKey: Uint8Array | null = null;
  let senderMaterial: SfuKeyRingEntry | null = null;
  let senderEpoch = 0;
  let nextVideoTrackTag = 1;
  let disposed = false;
  let greeted = false;

  /** Who is in the call: the only ones this device seals its key to. */
  let participants = new Set<string>();
  /** Wrap keys the others signed: peerId -> e2eeKeyHex. One may arrive before its author shows in the call. */
  const wrapKeys = new Map<string, string>();
  /** peerId -> the epoch and wrap key this device last sealed its key to, so one change sends once. */
  const sealedTo = new Map<string, string>();
  /** Remote sender keys: senderId -> Map<epoch, SfuKeyRingEntry>. */
  const remoteKeys = new Map<string, Map<number, SfuKeyRingEntry>>();
  const lastWantSent = new Map<string, number>();
  const lastWantReplied = new Map<string, number>();

  const caps = supportsSfuE2ee();
  const resolvedWorkerUrl = workerUrl !== undefined ? workerUrl : sfuE2eeWorkerUrl(import.meta.url, globalThis.location?.origin);
  const useScriptTransform = caps.scriptTransform && resolvedWorkerUrl !== null;
  const useLegacyEncodedStreams = !useScriptTransform && caps.legacyEncodedStreams;
  let worker: Worker | null = null;

  function requestMissingKey(peerId: string): void {
    if (disposed || !wrapPublicKeyHex || peerId === selfKey) return;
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
    w.addEventListener('error', () => { if (!disposed) onFailed?.(); });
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
    senderRawKey = nextRaw;
    senderMaterial = await deriveSfuEpochMaterial(nextRaw, callId, selfKey, senderEpoch);
    if (worker) {
      const copy = nextRaw.slice();
      worker.postMessage({ type: 'setSenderKey', callId, selfKey, epoch: senderEpoch, rawKey: copy.buffer }, [copy.buffer]);
    }
    onEpochChange?.(senderEpoch);
  }

  /**
   * Seal the current key to those of `peerIds` whose wrap key is known and who were not sent it yet
   * (`again`: who asks may have lost it); the others get it with their want.
   */
  async function distributeTo(peerIds: Iterable<string>, again = false): Promise<void> {
    const sending = (key: string) => `${senderEpoch}:${key}`;
    const validTargets = [...peerIds].flatMap(peerId => {
      const key = wrapKeys.get(peerId);
      return key && (again || sealedTo.get(peerId) !== sending(key)) ? [[peerId, key] as const] : [];
    });
    if (disposed || !senderRawKey || !wrapPublicKeyHex || senderEpoch < 1 || validTargets.length === 0) return;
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
      if (disposed) return;
      // One that is lost is asked for again by who misses it
      await sendKeySignal({ v: 1, callId, senderId: selfKey, epoch: senderEpoch, e2eeKey: wrapPublicKeyHex, boxes })
        .then(() => { for (const [peerId, key] of slice) sealedTo.set(peerId, sending(key)); }, () => {});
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

  /** Learn a wrap key its owner signed; whether it is new. */
  const learnWrapKey = (authorId: string, key: unknown): boolean => {
    if (typeof key !== 'string' || !MLKEM_PUBKEY_RE.test(key) || wrapKeys.get(authorId) === key) return false;
    wrapKeys.set(authorId, key);
    for (const peerId of wrapKeys.keys()) {
      if (wrapKeys.size <= MAX_WRAP_KEYS) break;
      if (!participants.has(peerId)) wrapKeys.delete(peerId);
    }
    return true;
  };

  /** Who is in the call now: someone new is sealed the current key; after someone left, the rest get a fresh one. */
  const syncParticipants = (list: readonly { readonly peerId: string }[]): Promise<void> =>
    enqueue(async () => {
      if (disposed) return;
      await init();
      const before = participants;
      participants = new Set(list.map(p => p.peerId).filter(peerId => peerId !== selfKey));
      if (!greeted) {
        greeted = true;
        await sendWantSignal({ v: 1, callId, to: null, e2eeKey: wrapPublicKeyHex! }).catch(() => {});
      }
      const departed = [...before].filter(peerId => !participants.has(peerId));
      if (departed.length > 0) {
        for (const peerId of departed) { wrapKeys.delete(peerId); sealedTo.delete(peerId); }
        await rotateOwnEpoch();
        await distributeTo(participants);
      } else {
        await distributeTo([...participants].filter(peerId => !before.has(peerId)));
      }
    });

  /**
   * Handle a `call/sfu.e2ee.want` from `authorId`: a device that starts, or one that missed this
   * device's key. Whoever is not in the call gets nothing.
   */
  const handleKeyWant = (authorId: string, rawPayload: unknown): Promise<boolean> =>
    enqueue(async () => {
      if (disposed || !rawPayload || typeof rawPayload !== 'object' || authorId === selfKey) return false;
      const payload = rawPayload as Partial<SfuE2eeWantSignalPayload>;
      if (payload.v !== 1 || payload.callId !== callId || (payload.to !== null && payload.to !== selfKey)) return false;
      const isNew = learnWrapKey(authorId, payload.e2eeKey);
      if (!participants.has(authorId) || (!isNew && payload.to === null)) return false;
      const now = Date.now();
      if (!isNew && now - (lastWantReplied.get(authorId) ?? 0) < WANT_REPLY_THROTTLE_MS) return false;
      lastWantReplied.set(authorId, now);
      await init();
      await distributeTo([authorId], true);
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
    // Who seals this device a key for the first time has not been sealed this device's yet
    if (learnWrapKey(authorId, payload.e2eeKey)) {
      void enqueue(async () => { if (participants.has(authorId)) await distributeTo([authorId]); }).catch(() => {});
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
      keepSenderEpoch(ring, material);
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
    if (!material) return false;
    const tag = trackTag & TRACK_TAG_MASK;
    const encrypted = await encryptSfuFrame(material, new Uint8Array(frame.data), {
      callId,
      senderId: selfKey,
      counter: material.nextCounter(tag),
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
        });
        return;
      }
    }
    const s = sender as unknown as {
      createEncodedStreams?: () => { readable: ReadableStream<SfuEncodedFrame>; writable: WritableStream<SfuEncodedFrame> };
    };
    if (typeof s.createEncodedStreams !== 'function') {
      throw new Error('SFU_E2EE_UNSUPPORTED: browser lacks RTCRtpSender encoded streams');
    }
    const { readable, writable } = s.createEncodedStreams();
    const transform = new TransformStream<SfuEncodedFrame, SfuEncodedFrame>({
      async transform(frame, controller) {
        try {
          const liveCodec = kind === 'video' && codec === 'auto' ? detectVideoCodec(sender) : codec;
          if (await encryptOutbound(frame, kind, { trackTag, codec: liveCodec })) controller.enqueue(frame);
        } catch {
          // Fail closed: a frame that could not be sealed is not sent
        }
      },
    });
    void readable.pipeThrough(transform).pipeTo(writable).catch(() => {});
  };

  // The SFU gives a transceiver that fell free to another track, maybe another participant's: the
  // `track` event comes again for the same receiver, whose encoded streams can be taken only once.
  const receiverPeers = new WeakMap<RTCRtpReceiver, string>();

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
        });
        return;
      }
    }
    const r = receiver as unknown as {
      createEncodedStreams?: () => { readable: ReadableStream<SfuEncodedFrame>; writable: WritableStream<SfuEncodedFrame> };
    };
    const attached = receiverPeers.has(receiver);
    receiverPeers.set(receiver, peerId);
    if (attached) return;
    if (typeof r.createEncodedStreams !== 'function') {
      throw new Error('SFU_E2EE_UNSUPPORTED: browser lacks RTCRtpReceiver encoded streams');
    }
    const { readable, writable } = r.createEncodedStreams();
    const transform = new TransformStream<SfuEncodedFrame, SfuEncodedFrame>({
      async transform(frame, controller) {
        try {
          if (await decryptInbound(receiverPeers.get(receiver) ?? peerId, frame, kind)) controller.enqueue(frame);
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
      useLegacyEncodedStreams,
      attachSender,
      attachReceiver,
    }),
    dispose() {
      disposed = true;
      if (senderRawKey) { senderRawKey.fill(0); senderRawKey = null; }
      if (wrapSecretKey) { wrapSecretKey.fill(0); wrapSecretKey = null; }
      senderMaterial = null;
      participants.clear();
      wrapKeys.clear();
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
