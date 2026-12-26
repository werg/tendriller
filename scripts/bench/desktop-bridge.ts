// The packed engine shares the core SDK across pages. For a local iteration
// bundle only the bridge into this disposable Desktop, keeping the runtime
// and sandbox build implementation on their ordinary shared imports.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from '../lib/esbuild.ts';

interface EsbuildResolveBuilder {
  onResolve(opts: { filter: RegExp }, cb: () => { path: string; external: boolean }): void;
}

export async function localBridge(root: string, desktop: string): Promise<void> {
  const entry = join(desktop, 'desktop-session.mjs');
  const source = await readFile(entry, 'utf8');
  if (!source.includes("'@tendriller/core/os-bridge'")) throw Error('Desktop bridge import changed.');
  await build({
    entryPoints: [join(root, 'session/os-bridge.ts')],
    bundle: true,
    format: 'esm',
    minify: true,
    outfile: join(desktop, 'local-os-bridge.mjs'),
    external: ['@chronolog/peer-session', '@chronolog/peer-session/*'],
    plugins: [{
      name: 'desktop-bridge',
      setup(builder: EsbuildResolveBuilder) {
        builder.onResolve({ filter: /^\.\/sandbox-build\.(?:mjs|ts)$/ }, () => ({ path: '@tendriller/core/sandbox-build', external: true }));
      },
    }],
  });
  await writeFile(entry, source.replace("'@tendriller/core/os-bridge'", "'./local-os-bridge.mjs'"));
}
