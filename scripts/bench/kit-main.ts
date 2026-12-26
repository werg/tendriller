// The size of `@tendriller/kit` itself, in the built browser SDK. A browser loads every module the
// file reaches, whichever names a page imports, so `bench:gate` holds it to what every page loads
// anyway: no more than its own modules imported one by one, and no more than budgets.json `kitMain`.
//
//   node scripts/bench/kit-main.ts [--root DIR]
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { brotliCompressSync } from 'node:zlib';

const STATIC_IMPORT = /(?:^|[;}\s])(?:import|export)\s*(?:[\w$*{][^'"();]*?\bfrom\s*)?["']([^"']+)["']/gu;

export interface StaticCost {
  files: number;
  bytes: number;
}

export interface KitMainCost {
  main: StaticCost;
  single: StaticCost;
}

export interface KitMainRow {
  scenario: string;
  kind: string;
  metric: string;
  value: number | null;
  budget: number;
  ok: boolean;
  enforced: boolean;
}

/** What `names` (files of `sdk`) make a browser load: `{ files, bytes }`, the bytes compressed as the host serves them. */
export function staticCost(sdk: string, names: string[]): StaticCost {
  const queue = names.map((name) => join(sdk, name));
  const seen = new Set(queue);
  for (const file of queue) {
    for (const [, spec] of readFileSync(file, 'utf8').matchAll(STATIC_IMPORT)) {
      const next = spec.startsWith('.') ? resolve(dirname(file), spec) : null;
      if (next && !seen.has(next) && existsSync(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return { files: queue.length, bytes: queue.reduce((sum, file) => sum + brotliCompressSync(readFileSync(file)).length, 0) };
}

/** The main file and the modules it re-exports, imported one by one. */
export function kitMainCost(root: string): KitMainCost | null {
  // The build says which one it is: folders of earlier builds may still lie beside it
  const release = join(root, 'server/src/runtime-release.json');
  const id = existsSync(release) ? (JSON.parse(readFileSync(release, 'utf8')) as { id?: string }).id : undefined;
  const sdk = join(root, 'server/public/_tendril/runtime', String(id), 'sdk');
  if (!existsSync(join(sdk, 'kit.mjs'))) return null;
  const { imports } = JSON.parse(readFileSync(join(sdk, 'importmap.json'), 'utf8')) as { imports: Record<string, string> };
  const own = [...readFileSync(join(root, 'docs/tutorial/shared/index.ts'), 'utf8').matchAll(/from '\.\/([^']+)\.(?:ts|mjs)'/gu)]
    .map(([, module]) => imports[`@tendriller/kit/${module}`].split('/').at(-1)!);
  return { main: staticCost(sdk, ['kit.mjs']), single: staticCost(sdk, own) };
}

/** Rows like gate.ts check(). */
export function checkKitMain(root: string, limit: { files: number; bytes: number }): KitMainRow[] {
  const cost = kitMainCost(root);
  const row = (metric: string, value: number | null, budget: number): KitMainRow => ({
    scenario: 'kit',
    kind: 'size',
    metric,
    value,
    budget,
    ok: value !== null && value <= budget,
    enforced: true,
  });
  return [
    row('main file, files', cost?.main.files ?? null, limit.files),
    row('main file, bytes (brotli)', cost?.main.bytes ?? null, limit.bytes),
    row('main file against its modules one by one', cost?.main.bytes ?? null, cost?.single.bytes ?? 0),
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { root: { type: 'string', default: resolve(import.meta.dirname, '../..') } } });
  console.log(JSON.stringify(kitMainCost(resolve(values.root))));
}
