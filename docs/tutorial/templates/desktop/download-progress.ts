// Honest download progress for a load made of several files fetched at once (Freedoom's five
// parts, an app's data): what has arrived, out of what the server said it would send. A fraction
// is shown only when every file's size is known and the bytes counted are the bytes it promised
// (a compressed response counts decoded bytes against an encoded length: then only the amount is
// shown). Nothing is estimated.
//
//   const tally = downloadProgress({ files: 5 });
//   tally.update('freedoom-0', received, total)   // from a fetch body's chunks and content-length
//   tally.read()   // { received, total, fraction, text: 'Downloading 6.1 of 14.8 MB · 41%' }

const MB = 1_000_000;

export interface DownloadProgressSnapshot {
  readonly received: number;
  readonly total: number | null;
  readonly fraction: number | null;
  readonly text: string;
}

/** Bytes in words: "820 KB", "6.1 MB". */
export function formatSize(bytes: number): string {
  if (bytes < MB) return `${Math.max(1, Math.round(bytes / 1000)).toLocaleString('en')} KB`;
  return `${(bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0)} MB`;
}

/** A tally of `files` downloads (null: not known yet). */
export function downloadProgress({ files = null }: { files?: number | null } = {}) {
  const seen = new Map<string, { received: number; total: number | null }>();
  return {
    update(name: string, received: number, total?: number | null): DownloadProgressSnapshot {
      const t = typeof total === 'number' && Number.isSafeInteger(total) && total > 0 ? total : null;
      seen.set(String(name), { received: Math.max(0, Number(received) || 0), total: t });
      return this.read();
    },
    read(): DownloadProgressSnapshot {
      let received = 0, total = 0, known = files === null || seen.size >= files;
      for (const entry of seen.values()) {
        received += entry.received;
        if (entry.total === null || entry.received > entry.total) known = false;
        else total += entry.total;
      }
      if (!known || !total) {
        return Object.freeze({ received, total: null, fraction: null, text: received ? `Downloading · ${formatSize(received)} so far` : 'Downloading…' });
      }
      const fraction = Math.min(1, received / total);
      return Object.freeze({ received, total, fraction,
        text: fraction >= 1 ? `Downloaded ${formatSize(total)}` : `Downloading ${formatSize(received)} of ${formatSize(total)} · ${Math.floor(fraction * 100)}%` });
    },
  };
}
