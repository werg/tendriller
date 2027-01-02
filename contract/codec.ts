// Canonical byte, hex, base64url, server-sent event and WebCrypto HMAC helpers shared across contract/, server/,
// session/, runtime/, tools/, and @tendriller/kit. Zero runtime dependencies.

/**
 * Encode raw bytes to lowercase hexadecimal.
 */
export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  return out;
}

/**
 * Decode an even-length hexadecimal string to bytes. Throws on invalid hex.
 */
export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/u.test(hex)) {
    throw new TypeError('Invalid hexadecimal string');
  }
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** The SHA-256 of `bytes` in lowercase hex. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return bytesToHex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)));
}

/** Node's `Buffer`, where there is one: this file is also built without Node's types. */
const nodeBuffer = (globalThis as unknown as { Buffer?: {
  from(buffer: ArrayBufferLike, byteOffset: number, length: number): { toString(encoding: 'base64'): string };
  from(text: string, encoding: 'base64'): ArrayLike<number>;
} }).Buffer;

/** Encode raw bytes as padded base64. */
export function bytesToBase64(bytes: Uint8Array): string {
  if (nodeBuffer) return nodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  const native = (bytes as { toBase64?: () => string }).toBase64;
  if (typeof native === 'function') return native.call(bytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Decode padded base64. */
export function base64ToBytes(text: string): Uint8Array<ArrayBuffer> {
  if (nodeBuffer) return new Uint8Array(nodeBuffer.from(text, 'base64'));
  const { fromBase64 } = Uint8Array as { fromBase64?: (input: string) => Uint8Array<ArrayBuffer> };
  if (typeof fromBase64 === 'function') return fromBase64.call(Uint8Array, text);
  const binary = atob(text);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Encode raw bytes as unpadded base64url.
 */
export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

/**
 * Decode a base64 or base64url string (padded or unpadded) to raw bytes.
 */
export function fromBase64Url(input: string): Uint8Array<ArrayBuffer> {
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Constant-time equality comparison for equal-length byte arrays.
 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/**
 * Compute HMAC-SHA256 using WebCrypto (works in browsers, Cloudflare Workers, and Node 24+).
 */
export async function hmacSha256(keyBytes: Uint8Array, messageBytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  // `Uint8Array.from` of a text is a 0 for every letter: messages that differ would get the same code
  if (!ArrayBuffer.isView(keyBytes) || !ArrayBuffer.isView(messageBytes)) {
    throw new TypeError('hmacSha256 takes bytes: encode a text first');
  }
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(keyBytes), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, Uint8Array.from(messageBytes)));
}

/** One event of a `text/event-stream`. */
export interface ServerSentEvent {
  /** `message` where the stream names none. */
  readonly event: string;
  readonly data: string;
}

/**
 * Cut the bytes of a `text/event-stream` into events, for a reader that gets them chunk by chunk: each call answers the
 * events its chunk completed. An event ends at an empty line, so one that a broken stream left open is never answered.
 */
export function serverSentEventParser(): (chunk: Uint8Array) => ServerSentEvent[] {
  const decoder = new TextDecoder();
  let rest = '', event = '', data: string[] = [];
  return chunk => {
    rest += decoder.decode(chunk, { stream: true });
    const lines = rest.split('\n'), events: ServerSentEvent[] = [];
    rest = lines.pop() ?? '';
    for (const raw of lines) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line === '') {
        if (data.length) events.push({ event: event || 'message', data: data.join('\n') });
        event = '';
        data = [];
        continue;
      }
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(line[colon + 1] === ' ' ? colon + 2 : colon + 1);
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    return events;
  };
}

/** The events of a `text/event-stream` body. Whoever stops reading early cancels the body, and so does `signal`, which ends the events. */
export async function* serverSentEvents(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<ServerSentEvent, void, undefined> {
  const reader = body.getReader(), parse = serverSentEventParser();
  let ended = false;
  const stop = (): void => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { ended = true; return; }
      yield* parse(value);
    }
  } finally {
    signal?.removeEventListener('abort', stop);
    if (!ended) stop();
    reader.releaseLock();
  }
}
