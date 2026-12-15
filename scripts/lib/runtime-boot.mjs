// The runtime files a page's boot loads, from the runtime build's own module graph (esbuild
// metafiles), so the Service Worker saves exactly them before a page switches to a release
// (runtime manifest `preload`; runtime/src/sw.ts savePublication).
import { join, relative } from 'node:path';

/**
 * Add one build's outputs to `graph` ({ assetPath: [statically imported assetPaths] }). Paths in an
 * esbuild metafile are relative to `workingDirectory`; they are recorded relative to `assets`.
 * A dynamic `import()` loads on demand, and an external import is no runtime file: neither is an edge.
 */
export function addRuntimeOutputs(graph, metafile, { assets, workingDirectory = process.cwd() }) {
  const assetPath = path => relative(assets, join(workingDirectory, path)).replaceAll('\\', '/');
  for (const [output, info] of Object.entries(metafile.outputs ?? {})) {
    if (output.endsWith('.map')) continue;
    graph[assetPath(output)] = (info.imports ?? []).filter(item => !item.external && item.kind !== 'dynamic-import').map(item => assetPath(item.path));
  }
  return graph;
}

/**
 * The boot closure: the roots (the script the host injects into every page, the Service Worker)
 * and every runtime file they import statically, transitively. A root the build did not produce is
 * an error: the boot would load a file the manifest cannot vouch for.
 */
export function runtimeBootClosure(graph, roots) {
  const closure = new Set(), pending = [...roots];
  for (const root of roots) if (!Object.hasOwn(graph, root)) throw Error(`The runtime build produced no ${root}`);
  while (pending.length) {
    const path = pending.pop();
    if (closure.has(path)) continue;
    closure.add(path);
    pending.push(...(graph[path] ?? []));
  }
  return closure;
}
