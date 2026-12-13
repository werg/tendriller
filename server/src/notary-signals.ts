import type { RelayedSignal } from '@chronolog/peer-session/log-service';

/** How long the relay holds a signal (Chronolog's `SIGNAL_TTL_MS`). */
const SIGNAL_TTL_MS = 120_000;

/**
 * The page's relay ring in its object's memory: relayed signal frames and the log's `$log` change
 * notices. Signal sockets are pushed what it appends; a session without one reads it by plain request
 * (`readSignals`), answered at once.
 */
export class NotarySignalRoom {
  readonly id = crypto.randomUUID();
  cursor = 0;
  private items: RelayedSignal[] = [];
  /** Until when the page's D1 row says it has listeners (the Worker then pushes it `$log` notices). */
  leaseUntil = 0;
  /** Until when a session reading by plain request is presumed (it reads at least once a minute). */
  readersUntil = 0;

  append(signal: RelayedSignal) {
    const item = { ...signal, seq: ++this.cursor };
    this.items.push(item);
    if (this.items.length > 512) this.items.shift();
    return item;
  }

  /** Signals after the reader's cursor (all held, from another ring) addressed to it or to everyone, not its own. */
  read(signerHex: string, body: { ring?: unknown; after?: unknown } | null | undefined) {
    const after = body?.ring === this.id && typeof body.after === 'number' && Number.isSafeInteger(body.after) ? body.after : 0;
    const since = Date.now() - SIGNAL_TTL_MS;
    const signals = this.items.filter(
      (s) => s.sentAtMs >= since && s.seq > after && s.from !== signerHex && (s.to === null || s.to === signerHex),
    );
    return { ring: this.id, cursor: this.cursor, signals };
  }
}
