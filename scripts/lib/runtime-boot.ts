// The runtime files a page's boot loads, from the runtime build's own module graph (esbuild
// metafiles), so the Service Worker saves exactly them before a page switches to a release
// (runtime manifest `preload`; runtime/src/sw.ts savePublication).
import { join, relative } from 'node:path';
import type { Metafile } from 'esbuild';

export type RuntimeModuleGraph = Record<string, string[]>;

/**
 * Add one build's outputs to `graph` ({ assetPath: [statically imported assetPaths] }). Paths in an
 * esbuild metafile are relative to `workingDirectory`; they are recorded relative to `assets`.
 * A dynamic `import()` loads on demand, and an external import is no runtime file: neither is an edge.
 */
export function addRuntimeOutputs(
  graph: RuntimeModuleGraph,
  metafile: Metafile,
  { assets, workingDirectory = process.cwd() }: { assets: string; workingDirectory?: string },
): RuntimeModuleGraph {
  const assetPath = (path: string): string => relative(assets, join(workingDirectory, path)).replaceAll('\\', '/');
  for (const [output, info] of Object.entries(metafile.outputs ?? {})) {
    if (output.endsWith('.map')) continue;
    graph[assetPath(output)] = (info.imports ?? [])
      .filter(item => !item.external && item.kind !== 'dynamic-import')
      .map(item => assetPath(item.path));
  }
  return graph;
}

/**
 * The boot closure: the roots (the script the host injects into every page, the Service Worker)
 * and every runtime file they import statically, transitively. A root the build did not produce is
 * an error: the boot would load a file the manifest cannot vouch for.
 */
export function runtimeBootClosure(graph: RuntimeModuleGraph, roots: string[]): Set<string> {
  const closure = new Set<string>();
  const pending = [...roots];
  for (const root of roots) if (!Object.hasOwn(graph, root)) throw Error(`The runtime build produced no ${root}`);
  while (pending.length) {
    const path = pending.pop();
    if (path === undefined || closure.has(path)) continue;
    closure.add(path);
    pending.push(...(graph[path] ?? []));
  }
  return closure;
}
