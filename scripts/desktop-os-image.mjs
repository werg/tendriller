// Write docs/tutorial/templates/desktop/os-image.json: the digest of the OS image this checkout's
// Desktop binds (`osImageDigest` of @chronolog/wasm-os, with the Desktop sandbox's options). The page
// compares it with its log's OS to tell administrators an update is available; the owner's device
// installs it (agent.mjs). It reads the image's indexes, not its files: run it after the image and
// the Chronolog pin are final, as the digest names both.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveWasmOsDir } from '../tools/cli/lib/wasm-os-runtime.mjs';
import { DESKTOP_SANDBOX } from '../docs/tutorial/templates/desktop/setup.mjs';

const { osImageDigest, osTopic } = await import(pathToFileURL(join(resolveWasmOsDir(), 'src/os.mjs')).href);
const image = osImageDigest(DESKTOP_SANDBOX.exceptions ? { exceptions: DESKTOP_SANDBOX.exceptions } : {});
const out = new URL('../docs/tutorial/templates/desktop/os-image.json', import.meta.url);
writeFileSync(out, JSON.stringify({ format: 'chronolog-os-image/v1', topic: osTopic(DESKTOP_SANDBOX.name), image }, null, 2) + '\n');
console.log(`${osTopic(DESKTOP_SANDBOX.name)}: ${image}`);
