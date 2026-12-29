// What pages open from the shared SDK, read from the sources that open it: the page Worker every
// generic page Worker imports, and the static imports of each template's page module.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'acorn';
import { transformSync } from 'esbuild';
import { buildSdkImportmap } from '../../contract/sdk-importmap.ts';

interface EstreeImportNode {
  source?: { value?: unknown };
}

interface EstreeProgram {
  body: EstreeImportNode[];
}

function readModuleAst(file: string): EstreeProgram {
  const raw = readFileSync(file, 'utf8');
  const code = /\.[cm]?ts$/.test(file)
    ? transformSync(raw, { loader: 'ts', format: 'esm' }).code
    : raw;
  return parse(code, { ecmaVersion: 'latest', sourceType: 'module' }) as unknown as EstreeProgram;
}

/** The SDK entry files that `files` and the template's own modules they import name, not counting what they load later. */
function entriesOf(files: readonly string[]): string[] {
  const map = buildSdkImportmap('.');
  const entries = new Set<string>();
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file) || !existsSync(file)) return;
    seen.add(file);
    for (const node of readModuleAst(file).body) {
      const specifier = node.source?.value;
      if (typeof specifier !== 'string') continue;
      if (specifier.startsWith('.')) {
        const target = resolve(dirname(file), specifier);
        if (existsSync(target)) visit(target);
        else if (target.endsWith('.mjs')) {
          const tsTarget = target.slice(0, -4) + '.ts';
          if (existsSync(tsTarget)) visit(tsTarget);
        }
      } else if (map[specifier]) {
        entries.add(map[specifier].slice(2));
      }
    }
  };
  files.forEach(visit);
  return [...entries];
}

/**
 * For each kind of realm in `templates`, the SDK entry files it imports at once.
 */
export function pageRoots(templates: string): string[][] {
  const roots: string[][] = [['kit-page-worker.mjs']];
  for (const template of readdirSync(templates).sort()) {
    const tsPage = join(templates, template, 'page.ts');
    const mjsPage = join(templates, template, 'page.mjs');
    const entries = entriesOf([existsSync(tsPage) ? tsPage : mjsPage]);
    if (entries.length) roots.push(entries);
  }
  return roots;
}

/** All that an app made from `template` imports before it draws: its page and its programs' module. */
export function appEntries(templates: string, template: string): string[] {
  return entriesOf(['page.ts', 'domain.ts'].map(file => join(templates, template, file))).sort();
}
