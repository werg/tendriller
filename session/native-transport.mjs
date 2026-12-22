import { serialize, deserialize } from 'node:v8';

const MAX_FRAME = 1_100_000, MAX_QUEUE = 4_400_000;
// A message larger than one frame travels as fragments (bit 31 of the length marks "more follows"; the last fragment carries the
// plain length) written under flow control, so a legitimate large result (a multi-megabyte topic) is never a reason to close the
// connection. Only the reassembled message is bounded, and a reader that stops draining is closed after a stall.
const MORE = 0x80000000, MAX_MESSAGE = 128 * 1024 * 1024, STALL_MS = 120_000;
/** @param {string} code */
const failure = (/** @type {string} */ code) => Object.assign(new Error(code), { code });

/**
 * Internal Unix frame codec. A terminal rejection gets one bounded flush.
 * @param {import('node:net').Socket} socket
 * @param {(message: unknown) => void} onMessage
 * @param {(cause: unknown) => unknown} onFailure Cleans up; the message it returns is the last one sent (`undefined`: none).
 * @param {{ maxFrame?: number, maxQueue?: number, maxMessage?: number, stallMs?: number }} [options]
 */
export function createNativeFrames(socket, onMessage, onFailure, { maxFrame = MAX_FRAME, maxQueue = MAX_QUEUE, maxMessage = MAX_MESSAGE, stallMs = STALL_MS } = {}) {
  let /** @type {Buffer} */ buffer = Buffer.alloc(0), closed = false, scheduled = false, /** @type {Buffer[]} */ fragments = [], fragmentBytes = 0;
  const frameOf = (/** @type {Buffer} */ payload, more = false) => {
    const header = Buffer.allocUnsafe(4); header.writeUInt32BE((payload.length | (more ? MORE : 0)) >>> 0);
    return Buffer.concat([header, payload]);
  };
  const encoded = (/** @type {unknown} */ value) => {
    const payload = serialize(value);
    if (payload.length > maxFrame || socket.writableLength + payload.length + 4 > maxQueue)
      throw failure('SUPERVISOR_BACKPRESSURE');
    return frameOf(payload);
  };
  // Outgoing messages in order: whole frames, or payloads written fragment by fragment as the socket drains.
  const /** @type {{ payload: Buffer, offset: number }[]} */ outgoing = []; let outgoingBytes = 0, pumping = false, /** @type {NodeJS.Timeout | undefined} */ stall;
  const pump = () => {
    if (pumping) return;
    pumping = true;
    while (!closed && !socket.destroyed && outgoing.length) {
      const item = outgoing[0], end = Math.min(item.payload.length, item.offset + maxFrame), last = end === item.payload.length;
      const ok = socket.write(frameOf(item.payload.subarray(item.offset, end), !last));
      outgoingBytes -= end - item.offset; item.offset = end;
      if (last) outgoing.shift();
      if (!ok) {
        clearTimeout(stall); stall = setTimeout(() => fail(failure('SUPERVISOR_BACKPRESSURE')), stallMs); stall.unref();
        socket.once('drain', () => { clearTimeout(stall); pumping = false; pump(); });
        return;
      }
    }
    clearTimeout(stall); pumping = false;
  };
  const fail = (/** @type {unknown} */ cause) => {
    if (closed) return;
    closed = true; buffer = Buffer.alloc(0); socket.pause();
    let terminal;
    try { terminal = onFailure(cause); } catch { /* A failing cleanup still fences the transport. */ }
    if (terminal === undefined || socket.destroyed) { socket.destroy(); return; }
    try {
      // send() is intentionally closed already. Write exactly this final frame
      // directly, then close gracefully so it is not discarded by destroy().
      socket.end(encoded(terminal));
      const timer = setTimeout(() => socket.destroy(), 250); timer.unref();
      socket.once('close', () => clearTimeout(timer));
    } catch { socket.destroy(); }
  };
  function drain() {
    scheduled = false;
    try {
      let count = 0;
      while (!closed && !socket.destroyed && buffer.length >= 4) {
        const header = buffer.readUInt32BE(0), more = (header & MORE) !== 0, size = header & ~MORE;
        if (!size || size > maxFrame) throw failure('SUPERVISOR_FRAME_LIMIT');
        if (buffer.length < size + 4) break;
        const payload = buffer.subarray(4, size + 4);
        buffer = buffer.subarray(size + 4);
        if (more || fragments.length) {
          fragmentBytes += payload.length;
          if (fragmentBytes > maxMessage) throw failure('SUPERVISOR_FRAME_LIMIT');
          fragments.push(Buffer.from(payload));
          if (more) continue;
          const whole = Buffer.concat(fragments); fragments = []; fragmentBytes = 0;
          onMessage(deserialize(whole)); continue;
        }
        onMessage(deserialize(payload));
        if (++count === 64 && buffer.length) {
          socket.pause(); scheduled = true;
          setImmediate(() => { drain(); if (!closed && !socket.destroyed) socket.resume(); }); break;
        }
      }
    } catch (error) { fail(error); }
  }
  socket.on('data', (/** @type {Buffer} */ chunk) => {
    if (closed) return;
    if (buffer.length + chunk.length > maxQueue) { fail(failure('SUPERVISOR_BACKPRESSURE')); return; }
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    if (!scheduled) drain();
  });
  socket.on('error', fail);
  socket.on('close', () => { closed = true; buffer = Buffer.alloc(0); fragments = []; outgoing.length = 0; clearTimeout(stall); });
  return {
    /** @param {unknown} value */
    send(value) {
      if (closed || socket.destroyed) throw failure('OWNER_UNREACHABLE');
      const payload = serialize(value);
      if (payload.length > maxMessage) throw failure('SUPERVISOR_FRAME_LIMIT');
      if (!outgoing.length && !pumping && payload.length <= maxFrame) {
        let frame;
        try { frame = encoded(value); } catch (error) { fail(error); throw error; }
        socket.write(frame); return;
      }
      // Fragmented or behind a fragmented message: queued in order and written as the socket drains. Only a reader that
      // lets more than one whole message pile up is cut off.
      if (outgoingBytes + payload.length > 2 * maxMessage) { const error = failure('SUPERVISOR_BACKPRESSURE'); fail(error); throw error; }
      outgoing.push({ payload, offset: 0 }); outgoingBytes += payload.length;
      pump();
    },
    close() { closed = true; buffer = Buffer.alloc(0); fragments = []; outgoing.length = 0; clearTimeout(stall); },
  };
}
