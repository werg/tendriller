// The host retains checkpoints independently of command replay. Applications
// interpret their own commands and report an observation of their settled state.
export const GUI_CHECKPOINT_LIMIT = 32 * 1024 * 1024;
const commandLimit = 2048;
const encoder = new TextEncoder();
const digestPattern = /^[0-9a-f]{64}$/;

export const guiDigest = (value: unknown): value is string => typeof value === 'string' && digestPattern.test(value);

export async function guiFingerprint(bytes: BufferSource): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function guiCheckpointLength(length: unknown): number {
  if (!Number.isSafeInteger(length) || (length as number) < 1 || (length as number) > GUI_CHECKPOINT_LIMIT)
    throw Error('Unsupported checkpoint size.');
  return length as number;
}

export function guiCheckpointBytes(bytes: unknown): Uint8Array<ArrayBuffer> {
  if (!(bytes instanceof Uint8Array)) throw Error('Expected checkpoint bytes.');
  guiCheckpointLength(bytes.byteLength);
  return bytes as Uint8Array<ArrayBuffer>;
}

/** A checkpoint's entry: the stored blob's size, its bytes' length and digest. */
export interface GuiCheckpointEntry {
  size: number;
  length: number;
  gzip?: boolean;
  digest: string;
}

export async function encodeGuiCheckpoint(bytes: Uint8Array) {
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

export async function decodeGuiCheckpoint(blob: Blob | null | undefined, entry: GuiCheckpointEntry): Promise<Uint8Array<ArrayBuffer>> {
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

/** Returns the command's JSON values when small enough to keep, else null. */
export function guiCommand(command: unknown): unknown[] | null {
  if (!Array.isArray(command) || typeof command[0] !== 'string' || !command[0] || command.length > commandLimit)
    return null;
  const copy = Array.from(command);
  for (const arg of copy) {
    if (arg === null || typeof arg === 'boolean' || Number.isFinite(arg)) continue;
    if (typeof arg !== 'string' || arg.length > commandLimit) return null;
  }
  return encoder.encode(JSON.stringify(copy)).length <= commandLimit ? copy : null;
}

/** A saved point of an app's window, as far as a replay reads it. */
export interface GuiPoint {
  id?: string;
  parent?: string | null;
  path?: unknown;
  action?: { kind?: string; observed?: unknown; command?: unknown } | null;
}

export function guiReplayPlan(
  previous: GuiPoint | null | undefined,
  point: GuiPoint | null | undefined,
): { command: unknown[]; observed: string } | null {
  const action = point?.action;
  if (!previous?.id || point?.parent !== previous.id || typeof point.path !== 'string' || previous.path !== point.path ||
      action?.kind !== 'input' || !guiDigest(action.observed)) return null;
  const command = guiCommand(action.command);
  return command && { command, observed: action.observed };
}

/** What an app window answers to a restore or a command. */
export interface GuiReply {
  restored?: boolean;
  observed?: string;
  action?: { observed?: string };
}

/** The app window a replay drives. */
export interface GuiView {
  request(method: string, bytes?: Uint8Array | null, observed?: string | null, command?: unknown[]): Promise<unknown>;
}

export function guiRestoreReply(reply: unknown, expected?: string | null): GuiReply {
  const answer = reply as GuiReply | null | undefined;
  if (answer?.restored !== true) throw Error('The app rejected this checkpoint or command.');
  if (expected && answer.observed !== expected) throw Error('Replay produced a different result.');
  return answer;
}

export async function replayGuiCommand(view: GuiView, { observed, command }: { command: unknown[]; observed: string }): Promise<GuiReply> {
  const reply = await view.request('perform', null, observed, command);
  return guiRestoreReply(reply, observed);
}

export async function compareGuiSuccessors(
  replayed: GuiView,
  retained: GuiView,
  steps: readonly { label: string; command: unknown[]; rejection?: string }[],
  initial: string,
) {
  const { compareSuccessors } = await import('./operation.ts');
  const describe = async (view: GuiView, step: (typeof steps)[number]) => {
    try {
      const { observed } = guiRestoreReply(await view.request('perform', null, null, step.command));
      return { result: 'accepted' as const, observed };
    } catch (error) {
      if (!step.rejection || !String((error as Error).message).includes(step.rejection))
        return { result: 'error' as const, error: String((error as Error).message).slice(0, 120) };
      const snapshot = await view.request('save').catch(() => null) as GuiReply | null;
      return { result: 'rejected' as const, observed: snapshot?.action?.observed };
    }
  };
  return compareSuccessors(steps, initial, (side, step) =>
    describe(side === 'replay' ? replayed : retained, step));
}
