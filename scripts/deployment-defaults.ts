import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { verifyRuntimeManifest, type RuntimeManifest } from './runtime-manifest.ts';

const root = resolve(import.meta.dirname, '..');
const brand = [
  '!/_tendril/brand/icon-64.png', '!/_tendril/brand/icon-180.png',
  '!/_tendril/brand/icon-192.png', '!/_tendril/brand/icon-512.png',
  '!/_tendril/brand/logo.png', '!/_tendril/brand/logo.webp',
  '!/_tendril/brand/favicon.ico', '!/favicon.ico',
];

/** The built runtime identity, read from the build output (or a restored deployment bundle). */
export function builtRuntimeId(base: string = root): string {
  const path = join(base, 'dist/runtime/assets/manifest.json');
  if (!existsSync(path)) throw Error('No built runtime: run npm run build (or restore the deployment bundle) first');
  const { id } = verifyRuntimeManifest(JSON.parse(readFileSync(path, 'utf8')) as RuntimeManifest);
  if (!existsSync(join(base, 'server/public/_tendril/runtime', id, 'manifest.json')))
    throw Error(`Built runtime ${id} is missing from server/public; rebuild before routing it statically`);
  return id;
}

// An explicit negative pattern never falls back to the Worker on a static 404.
// Exclude only the complete bundled release; historical releases retain R2 fallback.
// Its kernel entry (tendril.js) and engines (wasm/) are left to the Worker, which sends the build's
// brotli copy of each (server/src/runtime-assets.ts): a static asset can't, the edge compresses it again.
// Authored files, optional resources and the scoped service worker keep admission.
// Without a runtime ID (checked-in configs, local development) every runtime path
// reaches the Worker, which serves the bundled graph from ASSETS and older ones from R2.
// scripts/deploy-config.ts adds the built ID only to the generated deploy config.
export function assetRouting(id?: string): string[] {
  if (id === undefined) return ['/*', ...brand];
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Static routing needs the complete bundled runtime identity');
  return ['/*', ...['sdk/chunks/*', 'brand/*', 'tts/*', '*.mjs', '*.json', 'sw.js', 'voice-*.js'].map(files => `!/_tendril/runtime/${id}/${files}`), ...brand];
}

// Keep custom/error logs at full sampling without a routine record for every
// fetch, WebSocket frame and alarm. Platform aggregate metrics remain available.
export const observability = {
  enabled: true,
  logs: { enabled: true, head_sampling_rate: 1, invocation_logs: false },
};
