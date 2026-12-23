// Join the small files esbuild's code splitting leaves into a few, from the import graph alone.
//
// esbuild makes one chunk for each distinct set of entries that reach a module. With ~190 public
// entries that is hundreds of chunks, and a page fetches over a hundred before it is usable.
// Here, chunks that the same *roots* (what pages open: the page Worker and each template's page
// module) load are joined. A root therefore never downloads or runs a module it did not before.
// Any other entry may download a little more than it needs, up to the budget below.
//
// What stays: every public entry file, one instance of each module, static and lazy edges, and the
// order modules run in along every import edge (chunks are concatenated by esbuild itself).

import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { parse } from 'acorn';
import { build } from 'esbuild';

/**
 * @typedef {{ file: string, source: string, size: number, imports: string[], lazy: string[],
 *   names: string[], edits: { start: number, end: number, target: string, kind: 'import' | 'lazy', specifiers: { imported: string, local: string }[] | null, node: any }[],
 *   waits: boolean }} Module
 */

const relative = (/** @type {string} */ from, /** @type {string} */ to) => {
  const path = posix.relative(posix.dirname(from), to);
  return path.startsWith('.') ? path : `./${path}`;
};
const exportName = (/** @type {any} */ node) => node.type === 'Identifier' ? node.name : String(node.value);

/** @param {string} directory @param {string} file @returns {Module} */
function read(directory, file) {
  const source = readFileSync(join(directory, file), 'utf8');
  const tree = /** @type {any} */ (parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
  /** @type {Module} */
  const module = { file, source, size: Buffer.byteLength(source), imports: [], lazy: [], names: [], edits: [], waits: false };
  const resolve = (/** @type {string} */ specifier) => posix.join(posix.dirname(file), specifier);
  for (const node of tree.body) {
    if (node.type === 'ExportNamedDeclaration') {
      for (const specifier of node.specifiers) module.names.push(exportName(specifier.exported));
      for (const declaration of node.declaration?.declarations ?? (node.declaration ? [node.declaration] : [])) module.names.push(declaration.id.name);
    }
    if (node.type === 'ExportDefaultDeclaration') module.names.push('default');
    if (!['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type) || !node.source?.value.startsWith('.')) continue;
    const target = resolve(node.source.value);
    module.imports.push(target);
    // Named imports can be pointed into a joined file; `*` forms keep the original name.
    const specifiers = node.type === 'ImportDeclaration' && node.specifiers.every((/** @type {any} */ s) => s.type !== 'ImportNamespaceSpecifier')
      ? node.specifiers.map((/** @type {any} */ s) => ({ imported: s.type === 'ImportDefaultSpecifier' ? 'default' : exportName(s.imported), local: s.local.name }))
      : node.type === 'ExportNamedDeclaration'
        ? node.specifiers.map((/** @type {any} */ s) => ({ imported: exportName(s.local), local: exportName(s.exported) }))
        : null;
    module.edits.push({ start: node.start, end: node.end, target, kind: 'import', specifiers, node });
  }
  /** @param {any} node @param {boolean} inFunction */
  const walk = (node, inFunction) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'ImportExpression' && typeof node.source.value === 'string' && node.source.value.startsWith('.')) {
      const target = resolve(node.source.value);
      module.lazy.push(target);
      module.edits.push({ start: node.source.start, end: node.source.end, target, kind: 'lazy', specifiers: null, node });
    }
    if (!inFunction && (node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await))) module.waits = true;
    const inner = inFunction || /Function/u.test(node.type);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) for (const child of value) walk(child, inner);
      else if (value && typeof value === 'object') walk(value, inner);
    }
  };
  walk(tree, false);
  return module;
}

const digest = /** @param {...string} parts */ (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/**
 * A digest for each node that covers everything reachable from it, cycles included: the members of
 * a cycle share one (Tarjan's strongly connected components, which come out dependencies first).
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

/** @param {number} index a short, valid export name */
function short(index) {
  const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let name = '', rest = index;
  do { name += letters[rest % letters.length]; rest = Math.floor(rest / letters.length) - 1; } while (rest >= 0);
  return `_${name}`;
}

/**
 * Which chunks to join. Each group is a set of files that become one.
 * @param {Map<string, Module>} modules
 * @param {{ roots: string[][], entries: Set<string>, minimum: number, share: number }} options
 */
export function planGroups(modules, { roots, entries, minimum, share }) {
  const closure = (/** @type {string[]} */ from, /** @type {(file: string) => string[]} */ edges) => {
    const seen = new Set(from), queue = [...from];
    for (let file; (file = queue.pop()) !== undefined;) {
      for (const next of edges(file)) if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
    return seen;
  };
  const imports = (/** @type {string} */ file) => modules.get(file)?.imports ?? [];
  const reached = roots.map(files => closure(files, imports));
  // Everything something loads by name: public entries and lazy targets.
  const opened = new Set(entries);
  for (const module of modules.values()) for (const target of module.lazy) opened.add(target);
  const needs = [...opened].map(file => {
    const files = closure([file], imports);
    const bytes = [...files].reduce((sum, one) => sum + (modules.get(one)?.size ?? 0), 0);
    return { file, limit: bytes + Math.max(minimum, bytes * share) };
  });

  /** The group each file is in; a file alone is its own group. */
  const groupOf = new Map([...modules.keys()].map(file => [file, [file]]));
  const groupImports = (/** @type {string[]} */ group) => [...new Set(group.flatMap(imports).map(file => /** @type {string[]} */ (groupOf.get(file))))].filter(other => other !== group);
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
      for (const one of group) bytes += /** @type {Module} */ (modules.get(one)).size;
      for (const next of groupImports(group)) if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
    return bytes;
  };

  /** @type {Map<string, string[][]>} */
  const bySignature = new Map();
  // Dependencies first, so a group grows along the graph.
  const ordered = [];
  const visited = new Set();
  const visit = (/** @type {string} */ file) => {
    if (visited.has(file) || !modules.has(file)) return;
    visited.add(file);
    imports(file).forEach(visit);
    ordered.push(file);
  };
  [...roots.flat(), ...modules.keys()].forEach(visit);
  for (const file of ordered) {
    const signature = reached.map(files => files.has(file) ? '1' : '0').join('');
    if (entries.has(file) || !signature.includes('1') || /** @type {Module} */ (modules.get(file)).waits) continue;
    const groups = bySignature.get(signature) ?? [];
    bySignature.set(signature, groups);
    const single = /** @type {string[]} */ (groupOf.get(file));
    const joined = groups.find(group => {
      // Two groups joined by a path through a third would make a cycle once joined.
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
  return { groups: [...bySignature.values()].flat().filter(group => group.length > 1), ordered };
}

/**
 * Join chunks of an esbuild output in place.
 * @param {object} options
 * @param {string} options.directory the output directory
 * @param {string[]} options.entries public entry files, relative to it
 * @param {string[]} options.chunks the other files of the same build, relative to it
 * @param {string[][]} options.roots entry files each kind of page loads
 * @param {boolean} [options.minify]
 * @param {number} [options.minimum] bytes any other entry may download beyond what it needs
 * @param {number} [options.share] or this share of what it needs, whichever is more
 */
export async function groupChunks({ directory, entries, chunks, roots, minify = true, minimum = 16 * 1024, share = 0.1 }) {
  const modules = new Map([...entries, ...[...chunks].sort()].map(file => [file, read(directory, file)]));
  const entrySet = new Set(entries);
  const { groups } = planGroups(modules, { roots, entries: entrySet, minimum, share });

  // Each member's exports get names that are unique within its group.
  /** @type {Map<string, { group: string[], names: Map<string, string> }>} */
  const member = new Map();
  for (const group of groups) {
    let index = 0;
    for (const file of group) {
      member.set(file, { group, names: new Map(/** @type {Module} */ (modules.get(file)).names.map(name => [name, short(index++)])) });
    }
  }
  const unitOf = (/** @type {string} */ file) => member.get(file)?.group ?? single(file);
  /** @type {Map<string, string[]>} */
  const singles = new Map();
  const single = (/** @type {string} */ file) => singles.get(file) ?? /** @type {string[]} */ (singles.set(file, [file]).get(file));
  const identity = identify([...new Set([...modules.keys()].map(unitOf))], unit =>
    unit.flatMap(file => { const { imports, lazy } = /** @type {Module} */ (modules.get(file)); return [...imports, ...lazy].map(unitOf); }),
  unit => unit.map(file => `${file}\n${/** @type {Module} */ (modules.get(file)).source}`).join('\n'));
  const hashed = /** @param {string} stem @param {...string} parts */ (stem, ...parts) =>
    `chunks/${stem}-${digest(...parts).slice(0, 10).toUpperCase()}.mjs`;
  const stemOf = (/** @type {string} */ file) => basename(file, '.mjs').replace(/-[A-Z0-9]{8}$/u, '');
  const groupPath = (/** @type {string[]} */ group) => hashed('group', /** @type {string} */ (identity.get(group)));
  // Public entries keep their names; every other file is named after all it leads to.
  const pathOf = (/** @type {string} */ file) => entrySet.has(file) ? file
    : hashed(stemOf(file), file, /** @type {string} */ (identity.get(unitOf(file))));

  /**
   * One file's source with its relative specifiers pointed at the final names.
   * @param {Module} module @param {string} at the path its specifiers start from
   * @param {Set<string>} [keep] targets left alone
   */
  const rewrite = (module, at, keep) => {
    let source = '', from = 0;
    for (const edit of [...module.edits].sort((a, b) => a.start - b.start)) {
      if (keep?.has(edit.target)) continue;
      const joined = member.get(edit.target);
      let text;
      if (edit.kind === 'import' && joined && edit.specifiers) {
        const path = JSON.stringify(relative(at, groupPath(joined.group)));
        const names = edit.specifiers.map(({ imported, local }) => ({ name: /** @type {string} */ (joined.names.get(imported)), local }));
        text = edit.node.type === 'ImportDeclaration'
          ? names.length ? `import{${names.map(({ name, local }) => `${name} as ${local}`)}}from${path};` : `import${path};`
          : `export{${names.map(({ name, local }) => `${name} as ${JSON.stringify(local)}`)}}from${path};`;
      } else {
        // A `*` or lazy edge to a joined module keeps a file with that module's own names.
        if (joined) stubs.add(edit.target);
        const span = edit.kind === 'lazy' ? edit : edit.node.source;
        text = module.source.slice(edit.start, span.start) + JSON.stringify(relative(at, pathOf(edit.target))) + module.source.slice(span.end, edit.end);
      }
      source += module.source.slice(from, edit.start) + text;
      from = edit.end;
    }
    return source + module.source.slice(from);
  };

  /** @type {Set<string>} */
  const stubs = new Set();
  /** @type {Map<string, string>} */
  const output = new Map();
  for (const group of groups) {
    const inside = new Set(group);
    // Edges within the group stay for esbuild to follow; the others get their final names.
    const sources = new Map(group.map(file => [file, rewrite(/** @type {Module} */ (modules.get(file)), 'chunks/group.mjs', inside)]));
    const entry = group.map(file => {
      const names = [.../** @type {{ names: Map<string, string> }} */ (member.get(file)).names];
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
    output.set(groupPath(group), result.outputFiles[0].text);
  }
  for (const [file, module] of modules) {
    if (!member.has(file)) output.set(pathOf(file), rewrite(module, file));
  }
  for (const file of stubs) {
    const { group, names } = /** @type {{ group: string[], names: Map<string, string> }} */ (member.get(file));
    const list = [...names].map(([name, renamed]) => `${renamed} as ${name}`);
    output.set(pathOf(file), `export{${list}}from${JSON.stringify(relative(file, groupPath(group)))};\n`);
  }
  for (const file of chunks) rmSync(join(directory, file));
  for (const [file, source] of output) writeFileSync(join(directory, file), source);
  return { groups: groups.length, joined: member.size, stubs: stubs.size };
}
