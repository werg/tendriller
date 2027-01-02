import type { StreamFilter } from './webext.ts';

export interface Gathered {
  readonly bytes: Uint8Array;
  /** False if there was more than the limit. The rest then still waits. */
  readonly whole: boolean;
}

/** Hold back a response and collect it. Null if the browser gave none of it, and then there is nothing to pass on. */
export function gather(filter: StreamFilter, limit: number): Promise<Gathered | null> {
  return new Promise(resolve => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const done = (whole: boolean): void => {
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
      resolve({ bytes, whole });
    };
    filter.ondata = ({ data }) => {
      chunks.push(new Uint8Array(data));
      size += data.byteLength;
      if (size <= limit) return;
      filter.suspend();
      done(false);
    };
    filter.onstop = () => done(true);
    filter.onerror = () => resolve(null);
  });
}

/** Let a held response go on to the page. */
export function pass(filter: StreamFilter, { bytes, whole }: Gathered): void {
  filter.write(bytes);
  if (whole) filter.close();
  else filter.disconnect();
}
