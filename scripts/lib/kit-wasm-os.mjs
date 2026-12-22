// Chronolog OS as the kit ships it (`@tendriller/kit/wasm-os`): the package's source and its own
// name, version and exports beside it. A user's workspace installs the kit, never
// @chronolog/wasm-os, so a template page's `@chronolog/wasm-os/<subpath>` imports build from this
// copy (tools/cli/lib/page-derivation.mjs `bundledWasmOsModule`), as the tools run it
// (tools/cli/lib/wasm-os-runtime.mjs).
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function installKitWasmOs(kitDir, wasmOsSource) {
  cpSync(join(wasmOsSource, 'src'), join(kitDir, 'wasm-os/src'), { recursive: true });
  const types = join(wasmOsSource, 'types');
  if (existsSync(types)) cpSync(types, join(kitDir, 'wasm-os/types'), { recursive: true });
  const { name, version, type, exports } = JSON.parse(readFileSync(join(wasmOsSource, 'package.json'), 'utf8'));
  mkdirSync(join(kitDir, 'wasm-os'), { recursive: true });
  writeFileSync(join(kitDir, 'wasm-os/package.json'), JSON.stringify({ name, version, type, exports }, null, 2) + '\n');
}
