// Write docs/tutorial/templates/desktop/os-image.json: the digest of the OS image this checkout's
// Desktop binds (`osImageDigest` of @chronolog/wasm-os, with the Desktop sandbox's options). The page
// compares it with its log's OS to tell administrators an update is available; the owner's device
// installs it (agent.ts). Use the same release root as page setup, after the OS and runtime pins are final.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { releaseOsImageDigest } from './lib/os-images.ts';
import { resolveWasmOsDir } from '../tools/cli/lib/wasm-os-runtime.ts';
import { exportFile, type ExportTarget } from './lib/package-exports.ts';

const ROOT = join(import.meta.dirname, '..');
const SDK = join(ROOT, 'dist/sdk');
let sdkExports: Record<string, ExportTarget> | undefined;

registerHooks({
  resolve(specifier, context, next) {
    const sub = /^@tendriller\/core(\/.+)?$/u.exec(specifier);
    if (!sub) return next(specifier, context);
    const tsSource = sub[1] ? join(ROOT, 'session', sub[1].slice(1) + '.ts') : null;
    if (tsSource !== null && existsSync(tsSource)) return { url: pathToFileURL(tsSource).href, shortCircuit: true };
    const mjsSource = sub[1] ? join(ROOT, 'session', sub[1].slice(1) + '.mjs') : null;
    if (mjsSource !== null && existsSync(mjsSource)) return { url: pathToFileURL(mjsSource).href, shortCircuit: true };
    if (!existsSync(join(SDK, 'package.json'))) return next(specifier, context);
    sdkExports ??= (JSON.parse(readFileSync(join(SDK, 'package.json'), 'utf8')) as { exports: Record<string, ExportTarget> }).exports;
    const target = sdkExports['.' + (sub[1] ?? '')];
    const file = exportFile(target);
    return file ? { url: pathToFileURL(join(SDK, file)).href, shortCircuit: true } : next(specifier, context);
  },
});

const { DESKTOP_SANDBOX } = (await import('../docs/tutorial/templates/desktop/setup.ts')) as { DESKTOP_SANDBOX: { name: string } };
const { osTopic } = (await import(pathToFileURL(join(resolveWasmOsDir(), 'src/os.mjs')).href)) as { osTopic: (name: string) => string };
const image = await releaseOsImageDigest(ROOT);
const out = new URL('../docs/tutorial/templates/desktop/os-image.json', import.meta.url);
writeFileSync(out, JSON.stringify({ format: 'chronolog-os-image/v1', topic: osTopic(DESKTOP_SANDBOX.name), image }, null, 2) + '\n');
console.log(`${osTopic(DESKTOP_SANDBOX.name)}: ${image}`);
