// Chronolog OS as the kit ships it (`@tendriller/kit/wasm-os`): the package's source, its types and its own
// name, version and exports beside it. A user's workspace installs the kit, never
// @chronolog/wasm-os, so a template page's `@chronolog/wasm-os/<subpath>` imports build from this
// copy (tools/cli/lib/page-derivation.mjs `bundledWasmOsModule`), as the tools run it
// (tools/cli/lib/wasm-os-runtime.mjs).
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function installKitWasmOs(kitDir, wasmOsSource) {
  // The declarations go beside the source, where an import of `wasm-os/src/<file>.mjs` finds them too
  for (const dir of ['src', 'types']) cpSync(join(wasmOsSource, dir), join(kitDir, 'wasm-os/src'), { recursive: true });
  const { name, version, type, exports } = JSON.parse(readFileSync(join(wasmOsSource, 'package.json'), 'utf8').replaceAll('"./types/', '"./src/'));
  writeFileSync(join(kitDir, 'wasm-os/package.json'), JSON.stringify({ name, version, type, exports }, null, 2) + '\n');
}
