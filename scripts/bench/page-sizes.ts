// What a page of each kind loads before it runs, from the built browser SDK: the files its imports reach,
// compressed as they are served. A browser loads every module a file reaches, whichever names are imported,
// so a module that only some pages need belongs in a file of its own, or is loaded when it is used.
// scripts/test/page-sizes.test.ts holds each kind to budgets.json `pageSizes`.
//
//   node scripts/bench/page-sizes.ts [--root DIR]
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { brotliCompressSync } from 'node:zlib';

const VIEW = ['@tendriller/kit/helpers/persisted-view', '@tendriller/kit/helpers/boot-fetch', '@tendriller/kit/helpers/page-element'];
/** Its own log: the page's side, which has the live view in it, and its Worker. */
const LOG = ['@chronolog/peer-session/browser', '@tendriller/core/browser-owner', '@tendriller/kit/helpers/page-worker'];
/** The least that each kind of page imports to show live data. */
export const PAGE_KINDS: Readonly<Record<string, string[]>> = Object.freeze({
  'log only': [...VIEW, ...LOG],
  'Space only': [...VIEW, '@chronolog/peer-session/live-view', '@tendriller/kit/helpers/sources'],
  'log and Space': [...VIEW, ...LOG, '@tendriller/kit/helpers/sources'],
});

const STATIC_IMPORT = /(?:^|[;}\s])(?:import|export)\s*(?:[\w$*{][^'"();]*?\bfrom\s*)?["']([^"']+)["']/gu;

export interface PageStaticCost {
  files: number;
  bytes: number;
}

/** What `files` (paths) make a browser load: `{ files, bytes }`, the bytes compressed. */
export function staticCost(files: string[]): PageStaticCost {
  const seen = new Set(files);
  for (const file of seen) {
    for (const [, spec] of readFileSync(file, 'utf8').matchAll(STATIC_IMPORT)) {
      const next = spec.startsWith('.') ? resolve(dirname(file), spec) : null;
      if (next && existsSync(next)) seen.add(next);
    }
  }
  return { files: seen.size, bytes: [...seen].reduce((sum, file) => sum + brotliCompressSync(readFileSync(file)).length, 0) };
}

/** `{ files, bytes }` of each kind in the build of `root`. */
export function pageSizes(root: string, kinds: Readonly<Record<string, string[]>> = PAGE_KINDS): Record<string, PageStaticCost> {
  // The build says which one it is: folders of earlier builds may still lie beside it
  const { id } = JSON.parse(readFileSync(join(root, 'server/src/runtime-release.json'), 'utf8')) as { id: string };
  const sdk = join(root, 'server/public/_tendril/runtime', id, 'sdk');
  const { imports } = JSON.parse(readFileSync(join(sdk, 'importmap.json'), 'utf8')) as { imports: Record<string, string> };
  return Object.fromEntries(
    Object.entries(kinds).map(([kind, specifiers]) => [
      kind,
      staticCost(
        specifiers.map((specifier) => {
          if (!imports[specifier]) throw Error(`The browser SDK has no ${specifier}`);
          return join(sdk, imports[specifier].split('/').at(-1)!);
        }),
      ),
    ]),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { root: { type: 'string', default: resolve(import.meta.dirname, '../..') } } });
  console.log(JSON.stringify(pageSizes(resolve(values.root)), null, 2));
}
