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
import { parse } from 'acorn';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * @typedef {{ file: string, source: string, size: number, imports: string[], lazy: string[],
 *   names: string[], edits: { start: number, end: number, target: string, kind: 'import' | 'lazy', specifiers: { imported: string, local: string }[] | null, node: any }[],
 *   waits: boolean }} ParsedModule
 */

const relPath = (/** @type {string} */ from, /** @type {string} */ to) => {
  const path = posix.relative(posix.dirname(from), to);
  return path.startsWith('.') ? path : `./${path}`;
};
const exportName = (/** @type {any} */ node) => (node.type === 'Identifier' ? node.name : String(node.value));
const digest = /** @param {...string} parts */ (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/** @param {string} file @param {string} source @returns {ParsedModule} */
function parseModule(file, source) {
  const tree = /** @type {any} */ (parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
  /** @type {ParsedModule} */
  const mod = { file, source, size: Buffer.byteLength(source), imports: [], lazy: [], names: [], edits: [], waits: false };
  const resolveTarget = (/** @type {string} */ specifier) => posix.join(posix.dirname(file), specifier);
  for (const node of tree.body) {
    if (node.type === 'ExportNamedDeclaration') {
      for (const specifier of node.specifiers) mod.names.push(exportName(specifier.exported));
      for (const declaration of node.declaration?.declarations ?? (node.declaration ? [node.declaration] : [])) {
        if (declaration.id?.name) mod.names.push(declaration.id.name);
      }
    }
    if (node.type === 'ExportDefaultDeclaration') mod.names.push('default');
    if (!['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type) || !node.source?.value.startsWith('.')) continue;
    const target = resolveTarget(node.source.value);
    mod.imports.push(target);
    const specifiers = node.type === 'ImportDeclaration' && node.specifiers.every((/** @type {any} */ s) => s.type !== 'ImportNamespaceSpecifier')
      ? node.specifiers.map((/** @type {any} */ s) => ({ imported: s.type === 'ImportDefaultSpecifier' ? 'default' : exportName(s.imported), local: s.local.name }))
      : node.type === 'ExportNamedDeclaration'
        ? node.specifiers.map((/** @type {any} */ s) => ({ imported: exportName(s.local), local: exportName(s.exported) }))
        : null;
    mod.edits.push({ start: node.start, end: node.end, target, kind: 'import', specifiers, node });
  }
  /** @param {any} node @param {boolean} inFunction */
  const walk = (node, inFunction) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'ImportExpression' && node.source?.type === 'Literal' && typeof node.source.value === 'string' && node.source.value.startsWith('.')) {
      const target = resolveTarget(node.source.value);
      mod.lazy.push(target);
      mod.edits.push({ start: node.source.start, end: node.source.end, target, kind: 'lazy', specifiers: null, node });
    }
    if (!inFunction && (node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await))) mod.waits = true;
    const inner = inFunction || /Function/u.test(node.type);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) for (const child of value) walk(child, inner);
      else if (value && typeof value === 'object') walk(value, inner);
    }
  };
  walk(tree, false);
  return mod;
}

/**
 * Tarjan SCC content digest over a directed graph.
 * @template T @param {T[]} nodes @param {(node: T) => T[]} edges @param {(node: T) => string} content
 * @returns {Map<T, string>}
 */
function identify(nodes, edges, content) {
  /** @type {Map<T, string>} */
  const identity = new Map();
  /** @type {Map<T, number>} */
  const order = new Map();
  /** @type {T[]} */
  const stack = [];
  const visit = (/** @type {T} */ node) => {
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
        ...[...new Set(cycle.flatMap(edges).filter(next => !inside.has(next)).map(next => /** @type {string} */ (identity.get(next))))].sort());
      for (const one of cycle) identity.set(one, digest(shared, content(one)));
    }
    return low;
  };
  for (const node of nodes) if (!order.has(node)) visit(node);
  return identity;
}

/** @param {number} index */
function shortName(index) {
  const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let name = '', rest = index;
  do { name += letters[rest % letters.length]; rest = Math.floor(rest / letters.length) - 1; } while (rest >= 0);
  return `_${name}`;
}

/**
 * Plan acyclic chunk groups that share the same root reachability signature.
 * @param {Map<string, ParsedModule>} modules
 * @param {{ roots: string[][], entries: Set<string>, minimum: number, share: number }} options
 */
function planGroups(modules, { roots, entries, minimum, share }) {
  const closure = (/** @type {string[]} */ from) => {
    const seen = new Set(from), queue = [...from];
    for (let file; (file = queue.pop()) !== undefined;) {
      for (const next of modules.get(file)?.imports ?? []) if (modules.has(next) && !seen.has(next)) { seen.add(next); queue.push(next); }
    }
    return seen;
  };
  const imports = (/** @type {string} */ file) => (modules.get(file)?.imports ?? []).filter(next => modules.has(next));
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

  /** @type {Map<string, string[]>} */
  const groupOf = new Map([...modules.keys()].map(file => [file, [file]]));
  const groupImports = (/** @type {string[]} */ group) =>
    [...new Set(group.flatMap(imports).map(file => /** @type {string[]} */ (groupOf.get(file))))].filter(other => other !== group);
  const reaches = (/** @type {string[]} */ from, /** @type {string[]} */ to) => {
    const seen = new Set(), queue = groupImports(from).filter(next => next !== to);
    for (let group; (group = queue.pop());) {
      if (group === to) return true;
      if (!seen.has(group)) { seen.add(group); queue.push(...groupImports(group)); }
    }
    return false;
  };
  const cost = (/** @type {string} */ file) => {
    const seen = new Set([/** @type {string[]} */ (groupOf.get(file))]), queue = [...seen];
    let bytes = 0;
    for (let group; (group = queue.pop());) {
      for (const one of group) bytes += /** @type {ParsedModule} */ (modules.get(one)).size;
      for (const next of groupImports(group)) if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
    return bytes;
  };

  /** @type {Map<string, string[][]>} */
  const bySignature = new Map();
  /** @type {string[]} */
  const ordered = [];
  const visited = new Set();
  const visit = (/** @type {string} */ file) => {
    if (visited.has(file) || !modules.has(file)) return;
    visited.add(file);
    imports(file).forEach(visit);
    ordered.push(file);
  };
  [...roots.flat(), ...lazyRoots, ...modules.keys()].forEach(visit);
  for (const file of ordered) {
    if (protectedRoots.has(file) || /** @type {ParsedModule} */ (modules.get(file)).waits) continue;
    const eagerSig = reachedEager.map(files => (files.has(file) ? '1' : '0')).join('');
    let signature;
    if (eagerSig.includes('1')) {
      signature = `e:${eagerSig}`;
    } else {
      const lazySig = reachedLazy.map(files => (files.has(file) ? '1' : '0')).join('');
      if (!lazySig.includes('1')) continue;
      signature = `l:${lazySig}`;
    }
    const groups = bySignature.get(signature) ?? [];
    bySignature.set(signature, groups);
    const single = /** @type {string[]} */ (groupOf.get(file));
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

/**
 * Coalesce split chunks inside an in-memory build output map (`files`).
 * Leaves single-chunk builds completely untouched (zero-op fast path).
 *
 * @param {Map<string, Uint8Array>} files Output files from one esbuild run (mutated in place)
 * @param {object} options
 * @param {string[]} options.entries Entry module paths (e.g. `['page.mjs']`)
 * @param {string[][]} options.roots Eager root groups (e.g. `[['page.mjs']]`)
 * @param {Pick<typeof import('esbuild-wasm'), 'build'>} options.esbuild Pinned esbuild instance
 * @param {string} [options.chunkPrefix] Output prefix for grouped chunks (`'chunks/'` or `'runtime-'`)
 * @param {boolean} [options.minify]
 * @param {number} [options.minimum]
 * @param {number} [options.share]
 * @returns {Promise<{ groups: number, joined: number, stubs: number }>}
 */
export async function groupBundleChunks(files, {
  entries,
  roots,
  esbuild,
  chunkPrefix = 'chunks/',
  minify = true,
  minimum = 16 * 1024,
  share = 0.1,
}) {
  const entrySet = new Set(entries);
  const chunks = [...files.keys()].filter(path => path.endsWith('.mjs') && !entrySet.has(path)).sort();
  if (chunks.length < 2) return { groups: 0, joined: 0, stubs: 0 };

  /** @type {Map<string, ParsedModule>} */
  const modules = new Map();
  for (const file of [...entries, ...chunks]) {
    const bytes = files.get(file);
    if (!bytes) continue;
    modules.set(file, parseModule(file, decoder.decode(bytes)));
  }

  const groups = planGroups(modules, { roots, entries: entrySet, minimum, share });
  if (groups.length === 0) return { groups: 0, joined: 0, stubs: 0 };

  /** @type {Map<string, { group: string[], names: Map<string, string> }>} */
  const member = new Map();
  for (const group of groups) {
    let index = 0;
    for (const file of group) {
      member.set(file, { group, names: new Map(/** @type {ParsedModule} */ (modules.get(file)).names.map(name => [name, shortName(index++)])) });
    }
  }

  /** @type {Map<string, string[]>} */
  const singles = new Map();
  const single = (/** @type {string} */ file) => singles.get(file) ?? /** @type {string[]} */ (singles.set(file, [file]).get(file));
  const unitOf = (/** @type {string} */ file) => member.get(file)?.group ?? single(file);
  const identity = identify(
    [...new Set([...modules.keys()].map(unitOf))],
    unit => unit.flatMap(file => {
      const mod = /** @type {ParsedModule} */ (modules.get(file));
      return [...mod.imports, ...mod.lazy].filter(t => modules.has(t)).map(unitOf);
    }),
    unit => unit.map(file => `${file}\n${/** @type {ParsedModule} */ (modules.get(file)).source}`).join('\n'),
  );

  const hashed = /** @param {string} stem @param {...string} parts */ (stem, ...parts) =>
    `${chunkPrefix}${stem}-${digest(...parts).slice(0, 10).toUpperCase()}.mjs`;
  const stemOf = (/** @type {string} */ file) => basename(file, '.mjs').replace(/-[A-Z0-9]{8}$/u, '');
  const groupPath = (/** @type {string[]} */ group) => hashed('group', /** @type {string} */ (identity.get(group)));
  const pathOf = (/** @type {string} */ file) => (entrySet.has(file) ? file
    : hashed(stemOf(file), file, /** @type {string} */ (identity.get(unitOf(file)))));

  /** @type {Set<string>} */
  const stubs = new Set();
  /**
   * @param {ParsedModule} mod
   * @param {string} at
   * @param {Set<string>} [keep]
   */
  const rewrite = (mod, at, keep) => {
    let source = '', from = 0;
    for (const edit of [...mod.edits].sort((a, b) => a.start - b.start)) {
      if (!modules.has(edit.target) || keep?.has(edit.target)) continue;
      const joined = member.get(edit.target);
      let text;
      if (edit.kind === 'import' && joined && edit.specifiers && edit.specifiers.every(({ imported }) => joined.names.has(imported))) {
        const path = JSON.stringify(relPath(at, groupPath(joined.group)));
        const names = edit.specifiers.map(({ imported, local }) => ({ name: /** @type {string} */ (joined.names.get(imported)), local }));
        text = edit.node.type === 'ImportDeclaration'
          ? (names.length ? `import{${names.map(({ name, local }) => `${name} as ${local}`)}}from${path};` : `import${path};`)
          : `export{${names.map(({ name, local }) => `${name} as ${JSON.stringify(local)}`)}}from${path};`;
      } else {
        if (joined) stubs.add(edit.target);
        const span = edit.kind === 'lazy' ? edit : edit.node.source;
        text = mod.source.slice(edit.start, span.start) + JSON.stringify(relPath(at, pathOf(edit.target))) + mod.source.slice(span.end, edit.end);
      }
      source += mod.source.slice(from, edit.start) + text;
      from = edit.end;
    }
    return source + mod.source.slice(from);
  };

  /** @type {Map<string, string>} */
  const output = new Map();
  for (const group of groups) {
    const inside = new Set(group);
    const outFile = groupPath(group);
    const sources = new Map(group.map(file => [file, rewrite(/** @type {ParsedModule} */ (modules.get(file)), outFile, inside)]));
    const entry = group.map(file => {
      const names = [.../** @type {{ names: Map<string, string> }} */ (member.get(file)).names];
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
    output.set(outFile, result.outputFiles[0].text);
  }
  for (const [file, mod] of modules) {
    if (!member.has(file)) output.set(pathOf(file), rewrite(mod, pathOf(file)));
  }
  for (const file of stubs) {
    const { group, names } = /** @type {{ group: string[], names: Map<string, string> }} */ (member.get(file));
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
 * @param {Map<string, Uint8Array>} files
 * @param {string} entry
 * @returns {{ firstLevel: string[], closure: string[] }}
 */
export function staticMjsImportsOf(files, entry) {
  if (!files.has(entry)) return { firstLevel: [], closure: [] };
  /** @type {Map<string, string[]>} */
  const edges = new Map();
  const getEdges = (/** @type {string} */ file) => {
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
    const cur = /** @type {string} */ (stack.pop());
    for (const next of getEdges(cur)) {
      if (!seen.has(next)) { seen.add(next); stack.push(next); }
    }
  }
  const closure = [entry, ...[...seen].filter(p => p !== entry).sort()];
  return { firstLevel, closure };
}
