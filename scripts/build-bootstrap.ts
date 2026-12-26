import { buildSync } from './lib/esbuild.ts';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BuildResult } from 'esbuild';

// One maintained parser/downloader; the distributed executable needs only Node builtins.
export function buildBootstrap({ check = false }: { check?: boolean } = {}): BuildResult {
  const root = resolve(import.meta.dirname, '..');
  return buildSync({
    absWorkingDir: root,
    entryPoints: ['scripts/bootstrap/main.ts'],
    outfile: 'scripts/tendriller-bootstrap.mjs',
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    write: !check,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) buildBootstrap();
