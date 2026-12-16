import { LOG_CHANGED_SIGNAL, type RelayedSignal } from '@chronolog/peer-session/log-service';
import { forSignalSocket } from '../../contract/signal-delivery.mjs';

/** How long the relay holds a signal (Chronolog's `SIGNAL_TTL_MS`). */
const SIGNAL_TTL_MS = 120_000;

/**
 * The page's relay ring in its object's memory: relayed signal frames and the log's `$log` change
 * notices. Signal sockets are pushed what it appends, and a socket that connects (or reconnects)
 * first hears what it holds after the socket's cursor. Signals travel over sockets only.
 */
export class NotarySignalRoom {
  readonly id = crypto.randomUUID();
  cursor = 0;
  private items: RelayedSignal[] = [];
  /** Until when the page's D1 row says it has listeners (the Worker then pushes it `$log` notices). */
  leaseUntil = 0;

  append(signal: RelayedSignal) {
    const item = { ...signal, seq: ++this.cursor };
    // Live subscribers can ingest the signed public batch immediately. A
    // reconnect needs only the mark and tags to repair gaps from its cursor.
    const { publicBatch: _liveOnly, ...retained } = item;
    this.items.push(retained);
    if (this.items.length > 512) this.items.shift();
    return item;
  }

  /**
   * Signals after the reader's cursor (all held, from another ring) addressed to it or to everyone,
   * not its own: `from` and `to` are key ids (`signalKeyId`), so the reader is named by its `signerId`. Each `$log` change notice is replayed as `notice` gives it for this reader (the
   * service's `signalFor`: a guest's names no private domain, id or write count; null drops it).
   */
  async read(
    signerId: string,
    body: { ring?: unknown; after?: unknown } | null | undefined,
    notice: (signal: RelayedSignal) => Promise<RelayedSignal | null>,
  ) {
    let cursor = body?.ring === this.id && typeof body.after === 'number' && Number.isSafeInteger(body.after) ? body.after : 0;
    const since = Date.now() - SIGNAL_TTL_MS;
    const signals: RelayedSignal[] = [];
    // Until the ring holds nothing newer: a signal appended while a notice was checked is in the
    // answer, since the socket is not yet listed for pushes
    while (cursor < this.cursor) {
      const upTo = this.cursor;
      const due = this.items.filter((s) => s.sentAtMs >= since && s.seq > cursor && s.seq <= upTo && forSignalSocket(s, signerId));
      for (const s of due) {
        const seen = s.topic === LOG_CHANGED_SIGNAL ? await notice(s) : s;
        if (seen !== null) signals.push(seen);
      }
      cursor = upTo;
    }
    return { ring: this.id, cursor: this.cursor, signals };
  }
}
