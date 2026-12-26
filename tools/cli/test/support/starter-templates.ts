// The starter's templates/ for a test workspace, without the desktop's content packs: its Qt, CAD,
// Doom and NetHack data are about 60 MB of base64 JSON no CLI test reads, and most tests copy the tree.
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const starter = fileURLToPath(new URL('../../../../docs/tutorial/', import.meta.url));
const templates = join(starter, 'templates');
const desktop = join(templates, 'desktop');
const contentPack = (source: string): boolean =>
  source.startsWith(desktop) && source.endsWith('.json') && !source.endsWith('template.json') && !source.endsWith('tendril.json');

/** Copies the starter's templates/ to `destination` (content packs left out). */
export function copyStarterTemplates(destination: string): Promise<void> {
  return cp(templates, destination, { recursive: true, filter: (source) => !contentPack(source) });
}
