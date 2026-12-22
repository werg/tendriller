// The host retains checkpoints independently of command replay. Applications
// interpret their own commands and report an observation of their settled state.
export const GUI_CHECKPOINT_LIMIT = 32 * 1024 * 1024;
const commandLimit = 2048;
const encoder = new TextEncoder();
const digestPattern = /^[0-9a-f]{64}$/;

export const guiDigest = (/** @type {unknown} */ value) => typeof value === 'string' && digestPattern.test(value);

export async function guiFingerprint(/** @type {BufferSource} */ bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** @param {unknown} length @returns {number} */
export function guiCheckpointLength(length) {
  if (!Number.isSafeInteger(length) || /** @type {number} */ (length) < 1 || /** @type {number} */ (length) > GUI_CHECKPOINT_LIMIT)
    throw Error('Unsupported checkpoint size.');
  return /** @type {number} */ (length);
}

/** @param {unknown} bytes @returns {Uint8Array<ArrayBuffer>} */
export function guiCheckpointBytes(bytes) {
  if (!(bytes instanceof Uint8Array)) throw Error('Expected checkpoint bytes.');
  guiCheckpointLength(bytes.byteLength);
  return /** @type {Uint8Array<ArrayBuffer>} never shared memory */ (bytes);
}

/** A checkpoint's entry: the stored blob's size, its bytes' length and digest. @typedef {{ size: number, length: number, gzip?: boolean, digest: string }} GuiCheckpointEntry */

export async function encodeGuiCheckpoint(/** @type {Uint8Array} */ bytes) {
  const checked = guiCheckpointBytes(bytes);
  const digest = await guiFingerprint(checked);
  const raw = new Blob([checked]);
  if (bytes.length >= 256 && globalThis.CompressionStream) {
    const stream = raw.stream().pipeThrough(new CompressionStream('gzip'));
    const compressed = await new Response(stream).blob();
    if (compressed.size < raw.size * .95) return { digest, blob: compressed, gzip: true };
  }
  return { digest, blob: raw, gzip: false };
}

export async function decodeGuiCheckpoint(/** @type {Blob | null | undefined} */ blob, /** @type {GuiCheckpointEntry} */ entry) {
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

/** @param {unknown} command @returns {unknown[] | null} its JSON values, when small enough to keep */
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

/** A saved point of an app's window, as far as a replay reads it. @typedef {{ id?: string, parent?: string | null, path?: unknown, action?: { kind?: string, observed?: unknown, command?: unknown } | null }} GuiPoint */

/**
 * @param {GuiPoint | null | undefined} previous
 * @param {GuiPoint | null | undefined} point
 * @returns {{ command: unknown[], observed: string } | null}
 */
export function guiReplayPlan(previous, point) {
  const action = point?.action;
  if (!previous?.id || point?.parent !== previous.id || typeof point.path !== 'string' || previous.path !== point.path ||
      action?.kind !== 'input' || !guiDigest(action.observed)) return null;
  const command = guiCommand(action.command);
  return command && { command, observed: /** @type {string} `guiDigest` checked it */ (action.observed) };
}

/** What an app window answers to a restore or a command. @typedef {{ restored?: boolean, observed?: string, action?: { observed?: string } }} GuiReply */
/**
 * The app window a replay drives.
 * @typedef {{ request(method: string, bytes?: Uint8Array | null, observed?: string | null, command?: unknown[]): Promise<unknown> }} GuiView
 */

/**
 * @param {unknown} reply
 * @param {string | null} [expected]
 * @returns {GuiReply}
 */
export function guiRestoreReply(reply, expected) {
  const answer = /** @type {GuiReply | null | undefined} */ (reply);
  if (answer?.restored !== true) throw Error('The app rejected this checkpoint or command.');
  if (expected && answer.observed !== expected) throw Error('Replay produced a different result.');
  return answer;
}

/**
 * @param {GuiView} view
 * @param {{ command: unknown[], observed: string }} plan
 */
export async function replayGuiCommand(view, { observed, command }) {
  const reply = await view.request('perform', null, observed, command);
  return guiRestoreReply(reply, observed);
}

/**
 * @param {GuiView} replayed
 * @param {GuiView} retained
 * @param {readonly { label: string, command: unknown[], rejection?: string }[]} steps
 * @param {string} initial
 */
export async function compareGuiSuccessors(replayed, retained, steps, initial) {
  const { compareSuccessors } = await import('./operation.mjs');
  const describe = async (/** @type {GuiView} */ view, /** @type {(typeof steps)[number]} */ step) => {
    try {
      const { observed } = guiRestoreReply(await view.request('perform',null,null,step.command));
      return { result: /** @type {const} */ ('accepted'), observed };
    } catch (error) {
      if (!step.rejection || !String(/** @type {Error} */ (error).message).includes(step.rejection))
        return { result: /** @type {const} */ ('error'), error:String(/** @type {Error} */ (error).message).slice(0,120) };
      const snapshot = /** @type {GuiReply | null} */ (await view.request('save').catch(() => null));
      return { result: /** @type {const} */ ('rejected'), observed:snapshot?.action?.observed };
    }
  };
  return compareSuccessors(steps,initial,(side,step) =>
    describe(side === 'replay' ? replayed : retained,step));
}
