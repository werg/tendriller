// The shared SDK files a private page loads before it shows anything, so that its document can ask
// for all of them at once (server/src/inject.ts). Without that a browser finds them one after the
// other: the page's Worker file, the SDK module it names, that module's imports, theirs in turn.

import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

export interface PageBootFiles {
  /** What the page's own thread imports first (`kit-private-shell.mjs`), by path under the SDK. */
  readonly shell: readonly string[];
  /** What its Worker imports besides (`kit-page-worker.mjs`, and what that loads as it starts). */
  readonly worker: readonly string[];
  /** What an app made from the first template imports besides. Most apps share these files, and each is small. */
  readonly app: readonly string[];
}

const STATIC_IMPORT = /\b(?:from|import)\s*["'](\.{1,2}\/[^"']+\.mjs)["']/gu;

/** `start` and every file it imports statically, transitively, nearest first. */
export function staticClosure(directory: string, start: readonly string[]): string[] {
  const found = new Set(start);
  for (const file of found) {
    const path = join(directory, file);
    if (!existsSync(path)) throw Error(`The SDK build produced no ${file}`);
    for (const match of readFileSync(path, 'utf8').matchAll(STATIC_IMPORT)) found.add(posix.join(posix.dirname(file), match[1] as string));
  }
  return [...found];
}

export function pageBootFiles(directory: string, { ahead, app }: { readonly ahead: readonly string[]; readonly app: readonly string[] }): PageBootFiles {
  const shell = staticClosure(directory, ['kit-private-shell.mjs']), known = new Set(shell);
  const worker = staticClosure(directory, ['kit-page-worker.mjs', ...ahead]).filter(file => !known.has(file));
  worker.forEach(file => known.add(file));
  return { shell, worker, app: staticClosure(directory, app).filter(file => !known.has(file)) };
}
