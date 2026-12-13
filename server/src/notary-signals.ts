import type { RelayedSignal } from '@chronolog/peer-session/log-service';

/** Ephemeral state for one page DO. Every send/watch is authorized by a fresh R2 snapshot. */
export class NotarySignalRoom {
  readonly id = crypto.randomUUID();
  cursor = 0;
  private items: RelayedSignal[] = [];
  private waiters = new Set<() => void>();
  leaseUntil = 0;

  hasWaiters() {
    return this.waiters.size > 0;
  }

  append(signal: RelayedSignal) {
    const item = { ...signal, seq: ++this.cursor };
    this.items.push(item);
    if (this.items.length > 512) this.items.shift();
    for (const wake of this.waiters) wake();
    return item;
  }

  async read(signerHex: string, body: { ring?: string | null; after?: number; waitMs?: number } | null, longPoll: boolean) {
    const after = body?.ring === this.id && Number.isSafeInteger(body.after) ? body.after! : 0;
    const read = () =>
      this.items.filter(
        (s) =>
          s.sentAtMs >= Date.now() - 120_000 &&
          s.seq > after &&
          s.from !== signerHex &&
          (s.to === null || s.to === signerHex),
      );
    if (longPoll && (body?.waitMs ?? 0) > 0 && !read().length) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.min(25_000, body!.waitMs!));
        this.waiters.add(wake);
      });
    }
    return { ring: this.id, cursor: this.cursor, signals: read() };
  }
}
