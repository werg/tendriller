// Chronolog OS as the kit ships it (`@tendriller/kit/wasm-os`): the package's source, its types and its own
// name, version and exports beside it. A user's workspace installs the kit, never
// @chronolog/wasm-os, so a template page's `@chronolog/wasm-os/<subpath>` imports build from this
// copy (tools/cli/lib/page-derivation.ts `bundledWasmOsModule`), as the tools run it
// (tools/cli/lib/wasm-os-runtime.ts).
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface PackageMetadata {
  name?: string;
  version?: string;
  type?: string;
  exports?: Record<string, unknown>;
}

export function installKitWasmOs(kitDir: string, wasmOsSource: string): void {
  if (existsSync(join(wasmOsSource, 'dist'))) {
    // 0.16+: dist/ already holds both compiled .js modules and .d.ts declarations beside each other
    cpSync(join(wasmOsSource, 'dist'), join(kitDir, 'wasm-os/dist'), { recursive: true });
    const { name, version, type, exports } = JSON.parse(readFileSync(join(wasmOsSource, 'package.json'), 'utf8')) as PackageMetadata;
    writeFileSync(join(kitDir, 'wasm-os/package.json'), JSON.stringify({ name, version, type, exports }, null, 2) + '\n');
    return;
  }
  // 0.15: the declarations go beside the source, where an import of `wasm-os/src/<file>.mjs` finds them too
  for (const dir of ['src', 'types']) cpSync(join(wasmOsSource, dir), join(kitDir, 'wasm-os/src'), { recursive: true });
  const { name, version, type, exports } = JSON.parse(readFileSync(join(wasmOsSource, 'package.json'), 'utf8').replaceAll('"./types/', '"./src/')) as PackageMetadata;
  writeFileSync(join(kitDir, 'wasm-os/package.json'), JSON.stringify({ name, version, type, exports }, null, 2) + '\n');
}
