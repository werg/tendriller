// Write docs/tutorial/templates/desktop/os-image.json: the digest of the OS image this checkout's
// Desktop binds (`osImageDigest` of @chronolog/wasm-os, with the Desktop sandbox's options). The page
// compares it with its log's OS to tell administrators an update is available; the owner's device
// installs it (agent.mjs). It reads the image's indexes, not its files: run it after the image and
// the Chronolog pin are final, as the digest names both.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveWasmOsDir } from '../tools/cli/lib/wasm-os-runtime.mjs';

const ROOT = join(import.meta.dirname, '..');
const SDK = join(ROOT, 'dist/sdk');
let sdkExports;
registerHooks({
  resolve(specifier, context, next) {
    const sub = /^@tendriller\/core(\/.+)?$/u.exec(specifier);
    if (!sub) return next(specifier, context);
    const source = sub[1] ? join(ROOT, 'session', sub[1].slice(1) + '.mjs') : null;
    if (source !== null && existsSync(source)) return { url: pathToFileURL(source).href, shortCircuit: true };
    if (!existsSync(join(SDK, 'package.json'))) return next(specifier, context);
    sdkExports ??= JSON.parse(readFileSync(join(SDK, 'package.json'), 'utf8')).exports;
    const target = sdkExports['.' + (sub[1] ?? '')];
    const file = typeof target === 'string' ? target : target?.import;
    return file ? { url: pathToFileURL(join(SDK, file)).href, shortCircuit: true } : next(specifier, context);
  },
});

const { DESKTOP_SANDBOX } = await import('../docs/tutorial/templates/desktop/setup.mjs');

const { osImageDigest, osTopic } = await import(pathToFileURL(join(resolveWasmOsDir(), 'src/os.mjs')).href);
const image = osImageDigest(DESKTOP_SANDBOX.exceptions ? { exceptions: DESKTOP_SANDBOX.exceptions } : {});
const out = new URL('../docs/tutorial/templates/desktop/os-image.json', import.meta.url);
writeFileSync(out, JSON.stringify({ format: 'chronolog-os-image/v1', topic: osTopic(DESKTOP_SANDBOX.name), image }, null, 2) + '\n');
console.log(`${osTopic(DESKTOP_SANDBOX.name)}: ${image}`);
