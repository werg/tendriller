// Page-creation-only public closure. Parsing is shared with Chronolog; source
// bodies are never evaluated and ordinary authoring does not load this helper.
export async function publicProgramClosure({
  imports = {}, packages = {}, bundle, roots = [], resources = [], runtime, wasmModule,
} = {}) {
  const selected = [...new Set([
    ...roots,
    ...Object.keys(imports).filter(name => name.startsWith('chronolog/')),
  ])].filter(name => typeof name === 'string' && name.length);
  const standardOnly = selected.every(name => name.startsWith('chronolog/') &&
    !Object.hasOwn(imports, name) && !Object.hasOwn(packages, name) &&
    !Object.hasOwn(bundle?.imports ?? {}, name));
  if (standardOnly && resources.every(value => value == null)) {
    return { specs: new Set(selected), bundle: undefined };
  }

  const [{ DEFAULT_RUNTIME_MANIFEST, normalizeJsonValue }, kernel] = await Promise.all([
    import('@chronolog/peer-session'), import('@chronolog/peer-session/kernel'),
  ]);
  const {
    ContentAddressedStore, MemoryBytesStore, STANDARD_MODULE_SOURCES,
    computeCasHash, hashCasNode, decodeCasNode, putPackageDag,
    collectReducerModuleImports, contentResourceHashes,
  } = kernel;
  const resourceRoots = contentResourceHashes(resources.filter(value => value != null).map(value => normalizeJsonValue(value)));
  if (standardOnly && resourceRoots.length === 0) {
    return { specs: new Set(selected), bundle: undefined };
  }

  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const aliases = {}, encode = new TextEncoder();
  let total = 0;
  for (const [name, source] of Object.entries({ ...STANDARD_MODULE_SOURCES, ...imports })) {
    const bytes = encode.encode(source);
    total += bytes.length;
    if (total > 32 * 1024 * 1024) throw Error('GENESIS_PUBLIC_PROGRAM_LIMIT');
    aliases[name] = 'cas:sha256-' + await cas.put(bytes, [], 'public');
  }
  for (const [name, entry] of Object.entries(packages)) {
    aliases[name] = (await putPackageDag(cas, entry, entry.partition === 'private' ? 'private' : 'public')).ref;
  }
  for (const node of bundle?.casNodes ?? []) {
    if (hashCasNode(node.bytes) === node.hash) {
      const decoded = decodeCasNode(node.bytes);
      await cas.put(decoded.bytes, decoded.links, node.partition ?? 'public');
    } else if (computeCasHash(node.bytes) === node.hash) {
      await cas.put(node.bytes, [], node.partition ?? 'public');
    } else {
      throw Object.assign(Error('Public program content does not match its declared hash.'), {
        code: 'GENESIS_PROGRAM_HASH_MISMATCH',
      });
    }
  }
  Object.assign(aliases, bundle?.imports);

  const topics = Object.fromEntries(selected.map((module, index) => ['public' + index, { module }]));
  const closure = await collectReducerModuleImports({
    runtime: runtime ?? DEFAULT_RUNTIME_MANIFEST, imports: aliases, topics,
  }, Object.keys(topics), cas, {
    partition: 'public', maxModules: 4096, maxBytes: 32 * 1024 * 1024,
    ...(wasmModule ? { wasmModule } : {}),
  });
  const reachedRoots = new Set([...closure.roots, ...resourceRoots]);
  const specs = new Set(Object.keys(closure.imports));
  for (const [name, ref] of Object.entries(aliases)) {
    if (closure.roots.has(ref.slice('cas:sha256-'.length))) specs.add(name);
  }

  let publicBundle;
  if (bundle) {
    // Package files and explicit configuration resources share the same closed graph.
    const nodes = await cas.collectSubgraph([...reachedRoots], {
      allowedPartition: 'public', maxNodes: 4096, maxBytes: 32 * 1024 * 1024,
    });
    const reached = new Set(nodes.map(node => node.hash));
    publicBundle = {
      imports: Object.fromEntries(Object.entries(bundle.imports ?? {}).filter(([name]) => specs.has(name))),
      casNodes: (bundle.casNodes ?? []).filter(node => reached.has(node.hash)),
    };
  }
  return { specs, bundle: publicBundle };
}
