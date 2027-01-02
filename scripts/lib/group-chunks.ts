// Join the small files esbuild's code splitting leaves into a few, from the import graph alone.
//
// esbuild makes one chunk for each distinct set of entries that reach a module. With ~190 public
// entries that is hundreds of chunks, and a page fetches over a hundred before it is usable.
// Here, chunks that the same *roots* (what pages open: the page Worker and each template's page
// module) load are joined. A root therefore never downloads or runs a module it did not before.
// Any other public entry may download a little more than it needs, up to the budget below. A lazy
// import needs no budget: it is made where the roots' files are already loaded. `aheadRoots` are
// imported before anything asks for them, so what they load is kept apart from what they don't.
//
// What stays: every public entry file, one instance of each module, static and lazy edges, and the
// order modules run in along every import edge (chunks are concatenated by esbuild itself).

import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { parse } from 'acorn';
import { build } from 'esbuild';

export interface EstreeNode {
  type: string;
  start: number;
  end: number;
  name?: string;
  value?: unknown;
  source?: EstreeNode;
  specifiers?: EstreeNode[];
  declaration?: { declarations?: Array<{ id: { name: string } }>; id?: { name: string } } | null;
  exported?: EstreeNode;
  imported?: EstreeNode;
  local?: EstreeNode;
  await?: boolean;
  body?: EstreeNode[];
  [key: string]: unknown;
}

export interface ModuleEdit {
  start: number;
  end: number;
  target: string;
  kind: 'import' | 'lazy';
  specifiers: Array<{ imported: string; local: string }> | null;
  node: EstreeNode;
}

export interface ChunkModule {
  file: string;
  source: string;
  size: number;
  imports: string[];
  lazy: string[];
  names: string[];
  edits: ModuleEdit[];
  waits: boolean;
  hasExportAll: boolean;
}

export interface PlanGroupsOptions {
  roots: string[][];
  lazyRoots?: string[][];
  aheadRoots?: string[];
  entries: Set<string>;
  minimum: number;
  share: number;
}

export interface GroupChunksOptions {
  directory: string;
  entries: string[];
  chunks: string[];
  roots: string[][];
  /** Dynamic-only chunk roots: grouped apart without ever splitting any chunk statically reached by `roots`. */
  lazyRoots?: string[][];
  /** Inline dynamic `import("./stub.mjs")` targeting a joined group directly to the group file (zero stub RTT). */
  inlineLazy?: boolean;
  minify?: boolean;
  minimum?: number;
  share?: number;
  /** Files imported before anything asks: what they load is joined only with what they load. */
  aheadRoots?: string[];
}

const relative = (from: string, to: string): string => {
  const path = posix.relative(posix.dirname(from), to);
  return path.startsWith('.') ? path : `./${path}`;
};
const exportName = (node: EstreeNode): string => node.type === 'Identifier' ? (node.name ?? '') : String(node.value);

function read(directory: string, file: string): ChunkModule {
  const source = readFileSync(join(directory, file), 'utf8');
  const tree = parse(source, { ecmaVersion: 'latest', sourceType: 'module' }) as unknown as EstreeNode;
  const module: ChunkModule = { file, source, size: Buffer.byteLength(source), imports: [], lazy: [], names: [], edits: [], waits: false, hasExportAll: false };
  const resolve = (specifier: string): string => posix.join(posix.dirname(file), specifier);
  for (const node of tree.body ?? []) {
    if (node.type === 'ExportAllDeclaration') module.hasExportAll = true;
    if (node.type === 'ExportNamedDeclaration') {
      for (const specifier of node.specifiers ?? []) if (specifier.exported) module.names.push(exportName(specifier.exported));
      const decls = node.declaration?.declarations ?? (node.declaration ? [node.declaration] : []);
      for (const declaration of decls) if (declaration.id?.name) module.names.push(declaration.id.name);
    }
    if (node.type === 'ExportDefaultDeclaration') module.names.push('default');
    const sourceValue = node.source?.value;
    if (!['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type) || typeof sourceValue !== 'string' || !sourceValue.startsWith('.')) continue;
    const target = resolve(sourceValue);
    module.imports.push(target);
    // Named imports can be pointed into a joined file; `*` forms keep the original name.
    const specs = node.specifiers ?? [];
    const specifiers = node.type === 'ImportDeclaration' && specs.every(s => s.type !== 'ImportNamespaceSpecifier')
      ? specs.map(s => ({ imported: s.type === 'ImportDefaultSpecifier' ? 'default' : exportName(s.imported as EstreeNode), local: (s.local as EstreeNode).name ?? '' }))
      : node.type === 'ExportNamedDeclaration'
        ? specs.map(s => ({ imported: exportName(s.local as EstreeNode), local: exportName(s.exported as EstreeNode) }))
        : null;
    module.edits.push({ start: node.start, end: node.end, target, kind: 'import', specifiers, node });
  }
  const walk = (node: EstreeNode | null | undefined, inFunction: boolean): void => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'ImportExpression' && node.source && typeof node.source.value === 'string' && node.source.value.startsWith('.')) {
      const target = resolve(node.source.value);
      module.lazy.push(target);
      module.edits.push({ start: node.source.start, end: node.source.end, target, kind: 'lazy', specifiers: null, node });
    }
    if (!inFunction && (node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await))) module.waits = true;
    const inner = inFunction || /Function/u.test(node.type);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) for (const child of value) walk(child as EstreeNode, inner);
      else if (value && typeof value === 'object') walk(value as EstreeNode, inner);
    }
  };
  walk(tree, false);
  return module;
}

const digest = (...parts: string[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/**
 * A digest for each node that covers everything reachable from it, cycles included: the members of
 * a cycle share one (Tarjan's strongly connected components, which come out dependencies first).
 */
function identify<T>(nodes: T[], edges: (node: T) => T[], content: (node: T) => string): Map<T, string> {
  const identity = new Map<T, string>();
  const order = new Map<T, number>();
  const stack: T[] = [];
  const visit = (node: T): number => {
    const index = order.size;
    let low = index;
    order.set(node, index);
    stack.push(node);
    for (const next of edges(node)) {
      const seen = order.get(next);
      if (seen === undefined) low = Math.min(low, visit(next));
      else if (!identity.has(next)) low = Math.min(low, seen);
    }
    if (low === index) {
      const cycle = stack.splice(stack.indexOf(node));
      const inside = new Set(cycle);
      const shared = digest(...cycle.map(content).sort(),
        ...[...new Set(cycle.flatMap(edges).filter(next => !inside.has(next)).map(next => identity.get(next) ?? ''))].sort());
      for (const one of cycle) identity.set(one, digest(shared, content(one)));
    }
    return low;
  };
  for (const node of nodes) if (!order.has(node)) visit(node);
  return identity;
}

/** A short, valid export name. */
function short(index: number): string {
  const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let name = '';
  let rest = index;
  do { name += letters[rest % letters.length]; rest = Math.floor(rest / letters.length) - 1; } while (rest >= 0);
  return `_${name}`;
}

/**
 * Which chunks to join. Each group is a set of files that become one.
 */
export function planGroups(modules: Map<string, ChunkModule>, { roots, lazyRoots = [], aheadRoots = [], entries, minimum, share }: PlanGroupsOptions): { groups: string[][]; ordered: string[] } {
  const closure = (from: string[], edges: (file: string) => string[]): Set<string> => {
    const seen = new Set(from);
    const queue = [...from];
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      for (const next of edges(file)) if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
    return seen;
  };
  const imports = (file: string): string[] => modules.get(file)?.imports ?? [];
  const reached = roots.map(files => closure(files, imports));
  const lazyReached = lazyRoots.map(files => closure(files, imports));
  const ahead = closure(aheadRoots, imports);
  // What can be opened with nothing loaded yet: the public entries.
  const needs = [...entries].map(file => {
    const files = closure([file], imports);
    const bytes = [...files].reduce((sum, one) => sum + (modules.get(one)?.size ?? 0), 0);
    return { file, limit: bytes + Math.max(minimum, bytes * share) };
  });

  /** The group each file is in; a file alone is its own group. */
  const groupOf = new Map<string, string[]>([...modules.keys()].map(file => [file, [file]]));
  const groupImports = (group: string[]): string[][] =>
    [...new Set(group.flatMap(imports).map(file => groupOf.get(file) as string[]))].filter(other => other !== group);
  const reaches = (from: string[], to: string[]): boolean => {
    const seen = new Set<string[]>();
    const queue = groupImports(from).filter(next => next !== to);
    for (let group = queue.pop(); group !== undefined; group = queue.pop()) {
      if (group === to) return true;
      if (!seen.has(group)) { seen.add(group); queue.push(...groupImports(group)); }
    }
    return false;
  };
  const cost = (file: string): number => {
    const seen = new Set<string[]>([groupOf.get(file) as string[]]);
    const queue = [...seen];
    let bytes = 0;
    for (let group = queue.pop(); group !== undefined; group = queue.pop()) {
      for (const one of group) bytes += (modules.get(one) as ChunkModule).size;
      for (const next of groupImports(group)) if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
    return bytes;
  };

  const bySignature = new Map<string, string[][]>();
  // Dependencies first, so a group grows along the graph.
  const ordered: string[] = [];
  const visited = new Set<string>();
  const visit = (file: string): void => {
    if (visited.has(file) || !modules.has(file)) return;
    visited.add(file);
    imports(file).forEach(visit);
    ordered.push(file);
  };
  [...roots.flat(), ...lazyRoots.flat(), ...modules.keys()].forEach(visit);
  for (const file of ordered) {
    const staticSig = reached.map(files => files.has(file) ? '1' : '0').join('');
    let signature: string;
    if (staticSig.includes('1')) {
      signature = `s:${staticSig}:${ahead.has(file)}`;
    } else if (lazyReached.length > 0) {
      const lazySig = lazyReached.map(files => files.has(file) ? '1' : '0').join('');
      if (!lazySig.includes('1')) continue;
      signature = `l:${lazySig}:${ahead.has(file)}`;
    } else {
      continue;
    }
    if (entries.has(file) || (modules.get(file) as ChunkModule).waits) continue;
    const groups = bySignature.get(signature) ?? [];
    bySignature.set(signature, groups);
    const single = groupOf.get(file) as string[];
    // Join it where the public entries download the least for it. The first group with room would do too, but
    // spends their budgets on files they do not need, and leaves later files alone that belong together.
    let best: string[] | null = null;
    let least = Infinity;
    for (const group of groups) {
      // Two groups joined by a path through a third would make a cycle once joined.
      if (reaches(group, single) || reaches(single, group)) continue;
      group.push(file);
      groupOf.set(file, group);
      let bytes = 0;
      for (const need of needs) {
        const whole = cost(need.file);
        bytes = whole <= need.limit ? bytes + whole : Infinity;
        if (bytes >= least) break;
      }
      group.pop();
      groupOf.set(file, single);
      if (bytes < least) { best = group; least = bytes; }
    }
    if (best) {
      best.push(file);
      groupOf.set(file, best);
    } else groups.push(single);
  }
  return { groups: [...bySignature.values()].flat().filter(group => group.length > 1), ordered };
}

/**
 * Join chunks of an esbuild output in place.
 */
export async function groupChunks({ directory, entries, chunks, roots, lazyRoots = [], aheadRoots = [], inlineLazy = false, minify = true, minimum = 16 * 1024, share = 0.1 }: GroupChunksOptions): Promise<{ groups: number; joined: number; stubs: number; groupPaths: ReadonlyMap<string, string>; pathOf: (file: string) => string }> {
  const modules = new Map<string, ChunkModule>([...entries, ...[...chunks].sort()].map(file => [file, read(directory, file)]));
  const entrySet = new Set(entries);
  const { groups } = planGroups(modules, { roots, lazyRoots, aheadRoots, entries: entrySet, minimum, share });

  // Each member's exports get names that are unique within its group.
  const member = new Map<string, { group: string[]; names: Map<string, string> }>();
  for (const group of groups) {
    let index = 0;
    for (const file of group) {
      member.set(file, { group, names: new Map((modules.get(file) as ChunkModule).names.map(name => [name, short(index++)])) });
    }
  }
  const singles = new Map<string, string[]>();
  const single = (file: string): string[] => {
    const existing = singles.get(file);
    if (existing) return existing;
    const created = [file];
    singles.set(file, created);
    return created;
  };
  const unitOf = (file: string): string[] => member.get(file)?.group ?? single(file);
  const identity = identify(
    [...new Set([...modules.keys()].map(unitOf))],
    unit => unit.flatMap(file => {
      const { imports, lazy } = modules.get(file) as ChunkModule;
      return [...imports, ...lazy].map(unitOf);
    }),
    unit => unit.map(file => `${file}\n${(modules.get(file) as ChunkModule).source}`).join('\n'),
  );
  const hashed = (stem: string, ...parts: string[]): string =>
    `chunks/${stem}-${digest(...parts).slice(0, 10).toUpperCase()}.mjs`;
  const stemOf = (file: string): string => basename(file, '.mjs').replace(/-[A-Z0-9]{8}$/u, '');
  const groupPath = (group: string[]): string => hashed('group', identity.get(group) as string);
  // Public entries keep their names; every other file is named after all it leads to.
  const pathOf = (file: string): string => entrySet.has(file) ? file
    : hashed(stemOf(file), file, identity.get(unitOf(file)) as string);

  const stubs = new Set<string>();
  const validIdent = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u;
  const rewrite = (module: ChunkModule, at: string, keep?: Set<string>): string => {
    let source = '';
    let from = 0;
    const editRange = (edit: ModuleEdit): { start: number; end: number; inline: boolean } => {
      if (
        inlineLazy &&
        edit.kind === 'lazy' &&
        edit.node.type === 'ImportExpression' &&
        member.has(edit.target) &&
        !(modules.get(edit.target)?.hasExportAll ?? false)
      ) {
        return { start: edit.node.start, end: edit.node.end, inline: true };
      }
      return { start: edit.start, end: edit.end, inline: false };
    };
    for (const edit of [...module.edits].sort((a, b) => editRange(a).start - editRange(b).start)) {
      if (keep?.has(edit.target)) continue;
      const joined = member.get(edit.target);
      const range = editRange(edit);
      let text: string;
      if (range.inline && joined) {
        const path = JSON.stringify(relative(at, groupPath(joined.group)));
        const pairs = [...joined.names].map(([orig, renamed]) =>
          `${validIdent.test(orig) ? orig : JSON.stringify(orig)}:m.${renamed}`).join(',');
        text = `(import(${path}).then(m=>({${pairs}})))`;
      } else if (edit.kind === 'import' && joined && edit.specifiers) {
        const path = JSON.stringify(relative(at, groupPath(joined.group)));
        const names = edit.specifiers.map(({ imported, local }) => ({ name: joined.names.get(imported) as string, local }));
        text = edit.node.type === 'ImportDeclaration'
          ? names.length ? `import{${names.map(({ name, local }) => `${name} as ${local}`)}}from${path};` : `import${path};`
          : `export{${names.map(({ name, local }) => `${name} as ${JSON.stringify(local)}`)}}from${path};`;
      } else {
        // A `*` or lazy edge to a joined module keeps a file with that module's own names.
        if (joined) stubs.add(edit.target);
        const span = edit.kind === 'lazy' ? edit : (edit.node.source as EstreeNode);
        text = module.source.slice(edit.start, span.start) + JSON.stringify(relative(at, pathOf(edit.target))) + module.source.slice(span.end, edit.end);
      }
      source += module.source.slice(from, range.start) + text;
      from = range.end;
    }
    return source + module.source.slice(from);
  };

  const output = new Map<string, string>();
  for (const group of groups) {
    const inside = new Set(group);
    // Edges within the group stay for esbuild to follow; the others get their final names.
    const sources = new Map(group.map(file => [file, rewrite(modules.get(file) as ChunkModule, 'chunks/group.mjs', inside)]));
    const entry = group.map(file => {
      const names = [...(member.get(file) as { names: Map<string, string> }).names];
      return names.length ? `export{${names.map(([name, renamed]) => `${name} as ${renamed}`)}}from${JSON.stringify(`./${file}`)};` : `import${JSON.stringify(`./${file}`)};`;
    }).join('\n');
    const result = await build({
      stdin: { contents: entry, resolveDir: directory, loader: 'js' },
      bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022', minify, treeShaking: false, logLevel: 'error',
      plugins: [{
        name: 'group-chunks',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, args => {
            const file = args.importer && args.importer !== '<stdin>' ? posix.join(posix.dirname(args.importer), args.path) : posix.normalize(args.path);
            return inside.has(file) ? { path: file, namespace: 'member' } : { path: args.path, external: true };
          });
          builder.onLoad({ filter: /.*/, namespace: 'member' }, args => ({ contents: sources.get(args.path), loader: 'js' }));
        },
      }],
    });
    const outFile = result.outputFiles[0];
    if (!outFile) throw Error(`Group chunk build produced no output for ${groupPath(group)}`);
    output.set(groupPath(group), outFile.text);
  }
  for (const [file, module] of modules) {
    if (!member.has(file)) output.set(pathOf(file), rewrite(module, pathOf(file)));
  }
  for (const file of stubs) {
    const { group, names } = member.get(file) as { group: string[]; names: Map<string, string> };
    const list = [...names].map(([name, renamed]) => `${renamed} as ${name}`);
    output.set(pathOf(file), `export{${list}}from${JSON.stringify(relative(pathOf(file), groupPath(group)))};\n`);
  }
  for (const file of chunks) rmSync(join(directory, file));
  for (const [file, source] of output) writeFileSync(join(directory, file), source);
  const groupPaths = new Map<string, string>();
  for (const [file, info] of member) groupPaths.set(file, groupPath(info.group));
  return { groups: groups.length, joined: member.size, stubs: stubs.size, groupPaths, pathOf: file => groupPaths.get(file) ?? pathOf(file) };
}
