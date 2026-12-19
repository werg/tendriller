import { defineStandardBuild } from '@tendriller/kit/page-build';
import { readFileSync } from 'node:fs';
import { EXTERNAL_DESKTOP_ASSETS } from './desktop-assets.mjs';

// Single source of truth: combine declarative `tendril.json` copy entries with the
// content-addressed `EXTERNAL_DESKTOP_ASSETS` manifest (served from /_tendril/assets/<sha256>/).
const manifest = JSON.parse(readFileSync(new URL('./tendril.json', import.meta.url), 'utf8'));
const assets = new Set([
  ...(Array.isArray(manifest.copy) ? manifest.copy : []),
  ...Object.keys(EXTERNAL_DESKTOP_ASSETS),
]);

// sim/: the simulation worker, bundled alone with the kit's rollback runtime
export const pageBuild = defineStandardBuild({
  label: 'Chronolog Desktop',
  sharedRuntime: true,
  modules: manifest.modules ?? ['sim'],
  copy: [...assets],
});
