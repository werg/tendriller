// The host retains checkpoints independently of command replay. Applications
// interpret their own commands and report an observation of their settled state.
export const GUI_CHECKPOINT_LIMIT = 32 * 1024 * 1024;
const commandLimit = 2048;
const encoder = new TextEncoder();
const digestPattern = /^[0-9a-f]{64}$/;

export const guiDigest = value => typeof value === 'string' && digestPattern.test(value);

export async function guiFingerprint(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function guiCheckpointLength(length) {
  if (!Number.isSafeInteger(length) || length < 1 || length > GUI_CHECKPOINT_LIMIT)
    throw Error('Unsupported checkpoint size.');
  return length;
}

export function guiCheckpointBytes(bytes) {
  if (!(bytes instanceof Uint8Array)) throw Error('Expected checkpoint bytes.');
  guiCheckpointLength(bytes.byteLength);
  return bytes;
}

export async function encodeGuiCheckpoint(bytes) {
  guiCheckpointBytes(bytes);
  const digest = await guiFingerprint(bytes);
  const raw = new Blob([bytes]);
  if (bytes.length >= 256 && globalThis.CompressionStream) {
    const stream = raw.stream().pipeThrough(new CompressionStream('gzip'));
    const compressed = await new Response(stream).blob();
    if (compressed.size < raw.size * .95) return { digest, blob: compressed, gzip: true };
  }
  return { digest, blob: raw, gzip: false };
}

export async function decodeGuiCheckpoint(blob, entry) {
  if (!blob || blob.size !== entry.size) throw Error('Checkpoint data is missing.');
  const bytes = new Uint8Array(guiCheckpointLength(entry.length));
  const stream = entry.gzip ? blob.stream().pipeThrough(new DecompressionStream('gzip')) : blob.stream();
  const reader = stream.getReader();
  let offset = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (offset + value.length > bytes.length) {
      await reader.cancel();
      throw Error('Invalid checkpoint length.');
    }
    bytes.set(value, offset);
    offset += value.length;
  }
  if (offset !== bytes.length || await guiFingerprint(bytes) !== entry.digest)
    throw Error('Checkpoint failed its integrity check.');
  return bytes;
}

export function guiCommand(command) {
  if (!Array.isArray(command) || typeof command[0] !== 'string' || !command[0] || command.length > commandLimit)
    return null;
  const copy = Array.from(command);
  for (const arg of copy) {
    if (arg === null || typeof arg === 'boolean' || Number.isFinite(arg)) continue;
    if (typeof arg !== 'string' || arg.length > commandLimit) return null;
  }
  return encoder.encode(JSON.stringify(copy)).length <= commandLimit ? copy : null;
}

export function guiReplayPlan(previous, point) {
  const action = point?.action;
  if (!previous?.id || point?.parent !== previous.id || typeof point.path !== 'string' || previous.path !== point.path ||
      action?.kind !== 'input' || !guiDigest(action.observed)) return null;
  const command = guiCommand(action.command);
  return command && { command, observed: action.observed };
}

export function guiRestoreReply(reply, expected) {
  if (reply?.restored !== true) throw Error('The app rejected this checkpoint or command.');
  if (expected && reply.observed !== expected) throw Error('Replay produced a different result.');
  return reply;
}

export async function replayGuiCommand(view, { observed, command }) {
  const reply = await view.request('perform', null, observed, command);
  return guiRestoreReply(reply, observed);
}

export async function compareGuiSuccessors(replayed, retained, steps, initial) {
  const { compareSuccessors } = await import('./operation.mjs');
  const describe = async (view, step) => {
    try {
      const { observed } = guiRestoreReply(await view.request('perform',null,null,step.command));
      return { result: /** @type {const} */ ('accepted'), observed };
    } catch (error) {
      if (!step.rejection || !String(error.message).includes(step.rejection))
        return { result: /** @type {const} */ ('error'), error:String(error.message).slice(0,120) };
      const snapshot = await view.request('save').catch(() => null);
      return { result: /** @type {const} */ ('rejected'), observed:snapshot?.action?.observed };
    }
  };
  return compareSuccessors(steps,initial,(side,step) =>
    describe(side === 'replay' ? replayed : retained,step));
}
