// What pages open from the shared SDK, read from the sources that open it: the page Worker every
// generic page Worker imports, and the static imports of each template's page module.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'acorn';
import { buildSdkImportmap } from '../../contract/sdk-importmap.mjs';

/**
 * @param {string} templates the directory of page templates
 * @returns {string[][]} for each kind of realm, the SDK entry files it imports at once
 */
export function pageRoots(templates) {
  const map = buildSdkImportmap('.');
  const roots = [['kit-page-worker.mjs']];
  for (const template of readdirSync(templates).sort()) {
    const page = join(templates, template, 'page.mjs');
    if (!existsSync(page)) continue;
    /** @type {Set<string>} */
    const entries = new Set();
    const seen = new Set();
    const visit = (/** @type {string} */ file) => {
      if (seen.has(file) || !existsSync(file)) return;
      seen.add(file);
      for (const node of /** @type {any} */ (parse(readFileSync(file, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' })).body) {
        const specifier = node.source?.value;
        if (typeof specifier !== 'string') continue;
        if (specifier.startsWith('.')) visit(resolve(dirname(file), specifier));
        else if (map[specifier]) entries.add(map[specifier].slice(2));
      }
    };
    visit(page);
    if (entries.size) roots.push([...entries]);
  }
  return roots;
}
