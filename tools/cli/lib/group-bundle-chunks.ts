// Pure in-memory chunk coalescer for pinned page builds (`page-derivation.mjs`).
//
// esbuild code-splitting emits one shared chunk per distinct subset of entry + dynamic-import
// targets that reach a module. On rich pages with many lazy imports (Desktop, Worker with
// `@chronolog-lazy` modules), that shatters the eager startup graph into 100-250 micro-chunks.
//
// This pass joins chunks that share the same eager root reachability signature into a single
// bundle per signature (keeping lazy dynamic imports split and on-demand, preserving module
// singleton semantics, top-level await boundaries, and acyclic evaluation order). Operates
// strictly on an in-memory `Map<string, Uint8Array>` with the caller's pinned `esbuild` instance
// (native or esbuild-wasm), reading zero host filesystem paths so derived builds stay byte-identical.

import { createHash } from 'node:crypto';
import { basename, posix } from 'node:path';
import {
  parse,
  type ExportAllDeclaration,
  type ExportNamedDeclaration,
  type ForOfStatement,
  type Identifier,
  type ImportDeclaration,
  type ImportExpression,
  type Literal,
  type Node,
} from 'acorn';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

interface ModuleEdit {
  start: number;
  end: number;
  target: string;
  kind: 'import' | 'lazy';
  specifiers: { imported: string; local: string }[] | null;
  node: ImportDeclaration | ExportNamedDeclaration | ExportAllDeclaration | ImportExpression;
}

interface ParsedModule {
  file: string;
  source: string;
  size: number;
  imports: string[];
  lazy: string[];
  names: string[];
  edits: ModuleEdit[];
  waits: boolean;
}

const relPath = (from: string, to: string): string => {
  const path = posix.relative(posix.dirname(from), to);
  return path.startsWith('.') ? path : `./${path}`;
};
const exportName = (node: Identifier | Literal): string => (node.type === 'Identifier' ? node.name : String(node.value));
const digest = (...parts: string[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

function parseModule(file: string, source: string): ParsedModule {
  const tree = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const mod: ParsedModule = { file, source, size: Buffer.byteLength(source), imports: [], lazy: [], names: [], edits: [], waits: false };
  const resolveTarget = (specifier: string) => posix.join(posix.dirname(file), specifier);
  for (const node of tree.body) {
    if (node.type === 'ExportNamedDeclaration') {
      for (const specifier of node.specifiers) mod.names.push(exportName(specifier.exported));
      const decl = node.declaration;
      if (decl) {
        if ('declarations' in decl) {
          for (const declarator of decl.declarations) {
            if (declarator.id.type === 'Identifier') mod.names.push(declarator.id.name);
          }
        } else if (decl.id?.type === 'Identifier') {
          mod.names.push(decl.id.name);
        }
      }
    }
    if (node.type === 'ExportDefaultDeclaration') mod.names.push('default');
    if (
      (node.type !== 'ImportDeclaration' && node.type !== 'ExportNamedDeclaration' && node.type !== 'ExportAllDeclaration')
      || !node.source
      || typeof node.source.value !== 'string'
      || !node.source.value.startsWith('.')
    ) continue;
    const target = resolveTarget(node.source.value);
    mod.imports.push(target);
    let specifiers: { imported: string; local: string }[] | null = null;
    if (node.type === 'ImportDeclaration' && node.specifiers.every(s => s.type !== 'ImportNamespaceSpecifier')) {
      specifiers = node.specifiers.map(s => ({
        imported: s.type === 'ImportDefaultSpecifier' ? 'default' : exportName(s.imported),
        local: s.local.name,
      }));
    } else if (node.type === 'ExportNamedDeclaration') {
      specifiers = node.specifiers.map(s => ({
        imported: exportName(s.local),
        local: exportName(s.exported),
      }));
    }
    mod.edits.push({ start: node.start, end: node.end, target, kind: 'import', specifiers, node });
  }
  const walk = (node: unknown, inFunction: boolean): void => {
    if (!node || typeof node !== 'object') return;
    const astNode = node as Node;
    if (typeof astNode.type !== 'string') return;
    if (astNode.type === 'ImportExpression') {
      const importExpr = astNode as ImportExpression;
      if (importExpr.source.type === 'Literal' && typeof importExpr.source.value === 'string' && importExpr.source.value.startsWith('.')) {
        const target = resolveTarget(importExpr.source.value);
        mod.lazy.push(target);
        mod.edits.push({ start: importExpr.source.start, end: importExpr.source.end, target, kind: 'lazy', specifiers: null, node: importExpr });
      }
    }
    if (!inFunction && (astNode.type === 'AwaitExpression' || (astNode.type === 'ForOfStatement' && (astNode as ForOfStatement).await))) {
      mod.waits = true;
    }
    const inner = inFunction || /Function/u.test(astNode.type);
    for (const value of Object.values(astNode as unknown as Record<string, unknown>)) {
      if (Array.isArray(value)) for (const child of value) walk(child, inner);
      else if (value && typeof value === 'object') walk(value, inner);
    }
  };
  walk(tree, false);
  return mod;
}

/** Tarjan SCC content digest over a directed graph. */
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
      const shared = digest(
        ...cycle.map(content).sort(),
        ...[...new Set(cycle.flatMap(edges).filter(next => !inside.has(next)).map(next => identity.get(next) as string))].sort(),
      );
      for (const one of cycle) identity.set(one, digest(shared, content(one)));
    }
    return low;
  };
  for (const node of nodes) if (!order.has(node)) visit(node);
  return identity;
}

function shortName(index: number): string {
  const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let name = '';
  let rest = index;
  do { name += letters[rest % letters.length]; rest = Math.floor(rest / letters.length) - 1; } while (rest >= 0);
  return `_${name}`;
}

/** Plan acyclic chunk groups that share the same root reachability signature. */
function planGroups(
  modules: Map<string, ParsedModule>,
  { roots, entries, minimum, share }: { roots: string[][]; entries: Set<string>; minimum: number; share: number },
): string[][] {
  const closure = (from: string[]): Set<string> => {
    const seen = new Set(from);
    const queue = [...from];
    for (let file: string | undefined; (file = queue.pop()) !== undefined;) {
      for (const next of modules.get(file)?.imports ?? []) {
        if (modules.has(next) && !seen.has(next)) { seen.add(next); queue.push(next); }
      }
    }
    return seen;
  };
  const imports = (file: string): string[] => (modules.get(file)?.imports ?? []).filter(next => modules.has(next));
  const reachedEager = roots.map(closure);
  const eagerUnion = new Set(reachedEager.flatMap(set => [...set]));
  // Direct lazy dynamic-import targets of the eager graph (e.g. `desktop-session.mjs`, lazy apps,
  // `@chronolog-lazy` modules): their static subgraphs also fracture into dozens of micro-chunks,
  // so group chunks within each lazy reachability signature without ever adding bytes to eager roots.
  const lazyRoots = [...new Set([...eagerUnion].flatMap(file => modules.get(file)?.lazy ?? []))]
    .filter(target => modules.has(target) && !entries.has(target) && !eagerUnion.has(target))
    .sort();
  const reachedLazy = lazyRoots.map(target => closure([target]));
  const protectedRoots = new Set([...entries, ...lazyRoots]);
  const needs = [...protectedRoots].map(file => {
    const files = closure([file]);
    const bytes = [...files].reduce((sum, one) => sum + (modules.get(one)?.size ?? 0), 0);
    return { file, limit: bytes + Math.max(minimum, bytes * share) };
  });

  const groupOf = new Map<string, string[]>([...modules.keys()].map(file => [file, [file]]));
  const groupImports = (group: string[]): string[][] =>
    [...new Set(group.flatMap(imports).map(file => groupOf.get(file) as string[]))].filter(other => other !== group);
  const reaches = (from: string[], to: string[]): boolean => {
    const seen = new Set<string[]>();
    const queue = groupImports(from).filter(next => next !== to);
    for (let group: string[] | undefined; (group = queue.pop());) {
      if (group === to) return true;
      if (!seen.has(group)) { seen.add(group); queue.push(...groupImports(group)); }
    }
    return false;
  };
  const cost = (file: string): number => {
    const seen = new Set<string[]>([groupOf.get(file) as string[]]);
    const queue = [...seen];
    let bytes = 0;
    for (let group: string[] | undefined; (group = queue.pop());) {
      for (const one of group) bytes += (modules.get(one) as ParsedModule).size;
      for (const next of groupImports(group)) if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
    return bytes;
  };

  const bySignature = new Map<string, string[][]>();
  const ordered: string[] = [];
  const visited = new Set<string>();
  const visit = (file: string): void => {
    if (visited.has(file) || !modules.has(file)) return;
    visited.add(file);
    imports(file).forEach(visit);
    ordered.push(file);
  };
  [...roots.flat(), ...lazyRoots, ...modules.keys()].forEach(visit);
  for (const file of ordered) {
    if (protectedRoots.has(file) || (modules.get(file) as ParsedModule).waits) continue;
    const eagerSig = reachedEager.map(files => (files.has(file) ? '1' : '0')).join('');
    let signature: string;
    if (eagerSig.includes('1')) {
      signature = `e:${eagerSig}`;
    } else {
      const lazySig = reachedLazy.map(files => (files.has(file) ? '1' : '0')).join('');
      if (!lazySig.includes('1')) continue;
      signature = `l:${lazySig}`;
    }
    const groups = bySignature.get(signature) ?? [];
    bySignature.set(signature, groups);
    const single = groupOf.get(file) as string[];
    const joined = groups.find(group => {
      if (reaches(group, single) || reaches(single, group)) return false;
      group.push(file);
      groupOf.set(file, group);
      if (needs.every(need => cost(need.file) <= need.limit)) return true;
      group.pop();
      groupOf.set(file, single);
      return false;
    });
    if (!joined) groups.push(single);
  }
  return [...bySignature.values()].flat().filter(group => group.length > 1);
}

export interface GroupBundleChunksOptions {
  /** Entry module paths (e.g. `['page.mjs']`). */
  entries: string[];
  /** Eager root groups (e.g. `[['page.mjs']]`). */
  roots: string[][];
  /** Pinned esbuild instance. */
  esbuild: Pick<typeof import('esbuild-wasm'), 'build'>;
  /** Output prefix for grouped chunks (`'chunks/'` or `'runtime-'`). */
  chunkPrefix?: string;
  minify?: boolean;
  minimum?: number;
  share?: number;
}

/**
 * Coalesce split chunks inside an in-memory build output map (`files`).
 * Leaves single-chunk builds completely untouched (zero-op fast path).
 */
export async function groupBundleChunks(
  files: Map<string, Uint8Array>,
  {
    entries,
    roots,
    esbuild,
    chunkPrefix = 'chunks/',
    minify = true,
    minimum = 16 * 1024,
    share = 0.1,
  }: GroupBundleChunksOptions,
): Promise<{ groups: number; joined: number; stubs: number }> {
  const entrySet = new Set(entries);
  const chunks = [...files.keys()].filter(path => path.endsWith('.mjs') && !entrySet.has(path)).sort();
  if (chunks.length < 2) return { groups: 0, joined: 0, stubs: 0 };

  const modules = new Map<string, ParsedModule>();
  for (const file of [...entries, ...chunks]) {
    const bytes = files.get(file);
    if (!bytes) continue;
    modules.set(file, parseModule(file, decoder.decode(bytes)));
  }

  const groups = planGroups(modules, { roots, entries: entrySet, minimum, share });
  if (groups.length === 0) return { groups: 0, joined: 0, stubs: 0 };

  const member = new Map<string, { group: string[]; names: Map<string, string> }>();
  for (const group of groups) {
    let index = 0;
    for (const file of group) {
      member.set(file, { group, names: new Map((modules.get(file) as ParsedModule).names.map(name => [name, shortName(index++)])) });
    }
  }

  const singles = new Map<string, string[]>();
  const single = (file: string): string[] => {
    let arr = singles.get(file);
    if (!arr) { arr = [file]; singles.set(file, arr); }
    return arr;
  };
  const unitOf = (file: string): string[] => member.get(file)?.group ?? single(file);
  const identity = identify(
    [...new Set([...modules.keys()].map(unitOf))],
    unit => unit.flatMap(file => {
      const mod = modules.get(file) as ParsedModule;
      return [...mod.imports, ...mod.lazy].filter(t => modules.has(t)).map(unitOf);
    }),
    unit => unit.map(file => `${file}\n${(modules.get(file) as ParsedModule).source}`).join('\n'),
  );

  const hashed = (stem: string, ...parts: string[]) =>
    `${chunkPrefix}${stem}-${digest(...parts).slice(0, 10).toUpperCase()}.mjs`;
  const stemOf = (file: string) => basename(file, '.mjs').replace(/-[A-Z0-9]{8}$/u, '');
  const groupPath = (group: string[]) => hashed('group', identity.get(group) as string);
  const pathOf = (file: string) => (
    entrySet.has(file) ? file : hashed(stemOf(file), file, identity.get(unitOf(file)) as string)
  );

  const stubs = new Set<string>();
  const rewrite = (mod: ParsedModule, at: string, keep?: Set<string>): string => {
    let source = '';
    let from = 0;
    for (const edit of [...mod.edits].sort((a, b) => a.start - b.start)) {
      if (!modules.has(edit.target) || keep?.has(edit.target)) continue;
      const joined = member.get(edit.target);
      let text: string;
      if (edit.kind === 'import' && joined && edit.specifiers && edit.specifiers.every(({ imported }) => joined.names.has(imported))) {
        const path = JSON.stringify(relPath(at, groupPath(joined.group)));
        const names = edit.specifiers.map(({ imported, local }) => ({ name: joined.names.get(imported) as string, local }));
        text = edit.node.type === 'ImportDeclaration'
          ? (names.length ? `import{${names.map(({ name, local }) => `${name} as ${local}`)}}from${path};` : `import${path};`)
          : `export{${names.map(({ name, local }) => `${name} as ${JSON.stringify(local)}`)}}from${path};`;
      } else {
        if (joined) stubs.add(edit.target);
        const span = edit.kind === 'lazy'
          ? edit
          : (edit.node as ImportDeclaration | ExportNamedDeclaration | ExportAllDeclaration).source as Literal;
        text = mod.source.slice(edit.start, span.start) + JSON.stringify(relPath(at, pathOf(edit.target))) + mod.source.slice(span.end, edit.end);
      }
      source += mod.source.slice(from, edit.start) + text;
      from = edit.end;
    }
    return source + mod.source.slice(from);
  };

  const output = new Map<string, string>();
  for (const group of groups) {
    const inside = new Set(group);
    const outFile = groupPath(group);
    const sources = new Map(group.map(file => [file, rewrite(modules.get(file) as ParsedModule, outFile, inside)]));
    const entry = group.map(file => {
      const names = [...(member.get(file) as { names: Map<string, string> }).names];
      return names.length
        ? `export{${names.map(([name, renamed]) => `${name} as ${renamed}`)}}from${JSON.stringify(`./${file}`)};`
        : `import${JSON.stringify(`./${file}`)};`;
    }).join('\n');
    const result = await esbuild.build({
      stdin: { contents: entry, resolveDir: '/', loader: 'js' },
      absWorkingDir: '/',
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      minify,
      legalComments: 'none',
      charset: 'utf8',
      treeShaking: false,
      logLevel: 'silent',
      plugins: [{
        name: 'tendriller-group-chunks',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, args => {
            const file = args.importer && args.importer !== '<stdin>'
              ? posix.join(posix.dirname(args.importer), args.path)
              : posix.normalize(args.path);
            return inside.has(file) ? { path: file, namespace: 'member' } : { path: args.path, external: true };
          });
          builder.onLoad({ filter: /.*/, namespace: 'member' }, args => ({ contents: sources.get(args.path), loader: 'js' }));
        },
      }],
    });
    const firstOutput = result.outputFiles[0];
    if (!firstOutput) throw new Error(`esbuild produced no output for ${outFile}`);
    output.set(outFile, firstOutput.text);
  }
  for (const [file, mod] of modules) {
    if (!member.has(file)) output.set(pathOf(file), rewrite(mod, pathOf(file)));
  }
  for (const file of stubs) {
    const { group, names } = member.get(file) as { group: string[]; names: Map<string, string> };
    const list = [...names].map(([name, renamed]) => `${renamed} as ${name}`);
    const target = pathOf(file);
    output.set(target, `export{${list}}from${JSON.stringify(relPath(target, groupPath(group)))};\n`);
  }

  for (const file of chunks) files.delete(file);
  for (const [file, source] of output) files.set(file, encoder.encode(source));
  return { groups: groups.length, joined: member.size, stubs: stubs.size };
}

/**
 * Extract the static relative `.mjs` import graph starting from `entry` directly from built files
 * (so boot hints stay exact after chunk grouping).
 */
export function staticMjsImportsOf(
  files: Map<string, Uint8Array>,
  entry: string,
): { firstLevel: string[]; closure: string[] } {
  if (!files.has(entry)) return { firstLevel: [], closure: [] };
  const edges = new Map<string, string[]>();
  const getEdges = (file: string): string[] => {
    let list = edges.get(file);
    if (list !== undefined) return list;
    const bytes = files.get(file);
    if (!bytes) { edges.set(file, []); return []; }
    const mod = parseModule(file, decoder.decode(bytes));
    list = [...new Set(mod.imports.filter(t => t.endsWith('.mjs') && files.has(t) && (files.get(t)?.byteLength ?? 0) > 0))];
    edges.set(file, list);
    return list;
  };
  const firstLevel = [entry, ...getEdges(entry)];
  const seen = new Set([entry]);
  for (const stack = [entry]; stack.length;) {
    const cur = stack.pop() as string;
    for (const next of getEdges(cur)) {
      if (!seen.has(next)) { seen.add(next); stack.push(next); }
    }
  }
  const closure = [entry, ...[...seen].filter(p => p !== entry).sort()];
  return { firstLevel, closure };
}
