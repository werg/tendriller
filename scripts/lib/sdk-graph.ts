// Which shared SDK modules import which, read from the files as they are served. The Service
// Worker saves a page for offline use by it (runtime/src/sw.ts): a module's text cannot be
// searched for imports, since Chronolog's chunks carry the source of other programs as strings.
import { readdirSync } from 'node:fs';
import { join, posix, relative, resolve, sep } from 'node:path';
import { build } from './esbuild.ts';

export interface SdkGraph {
  /** Per module, by its path under `sdk/`: what it imports outright, and what on first use. */
  modules: Record<string, [imports: string[], onFirstUse: string[]]>;
  /** Modules only a proof takes: saved for offline use when something has loaded them, or imports them outright. */
  optional: string[];
}

export async function sdkGraph(directory: string, optional: RegExp): Promise<SdkGraph> {
  const files = readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.mjs'))
    .map(name => name.split(sep).join('/'))
    .sort();
  const parsed = await build({
    entryPoints: files.map(name => join(directory, name)),
    outdir: join(directory, '.unwritten'),
    bundle: true, write: false, metafile: true, format: 'esm', logLevel: 'silent',
    // Every import stays one, so each file is read by itself
    plugins: [{
      name: 'each-file-alone',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, args => (args.kind === 'entry-point' ? undefined : { path: args.path, external: true }));
      },
    }],
  });
  const known = new Set(files), graph: SdkGraph = { modules: {}, optional: files.filter(name => optional.test(name)) };
  const inputs = new Map(Object.entries(parsed.metafile.inputs)
    .map(([input, { imports }]) => [relative(directory, resolve(input)).split(sep).join('/'), imports]));
  // In the files' own order, so two builds of the same modules write the same bytes
  for (const name of files) {
    const imports = inputs.get(name);
    if (!imports) throw new Error(`SDK module was not read: ${name}`);
    const outright = new Set<string>(), firstUse = new Set<string>();
    for (const { path, kind } of imports) {
      const bare = path.split('?')[0]!;
      const target = bare.startsWith('/_tendril/sdk/') ? bare.slice('/_tendril/sdk/'.length)
        : bare.startsWith('.') ? posix.join(posix.dirname(name), bare) : null;
      if (target !== null && known.has(target)) (kind === 'dynamic-import' ? firstUse : outright).add(target);
    }
    graph.modules[name] = [[...outright].sort(), [...firstUse].filter(path => !outright.has(path)).sort()];
  }
  return graph;
}
