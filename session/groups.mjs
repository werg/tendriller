// Declared key groups (`tendril.json` "groups"): the page log keeps them in `log-groups.mjs`,
// where each group is a domain of the log created with the page and `groups.declare`
// (`log-admission.mjs`) reconciles who holds it. This module re-exports that model.
//
// `partitionGroupReducers` remains only because the CLI's `tendril page groups`
// (tools/cli/lib/page-groups.mjs) still calls it; the page log ignores its result. Remove
// it, and this module, once the CLI imports `declaredGroups` from `@tendriller/core/log-groups`.
import { declaredGroups, groupedTopics, normalizeGroupDeclaration, normalizeSelector } from './log-groups.mjs';

export { declaredGroups, groupedTopics, normalizeGroupDeclaration, normalizeSelector };

/** Resolve the authored reducer sources each partition needs, including transitive imports. */
export async function partitionGroupReducers({ imports = {}, topics = {}, groups, wasmModule }) {
  const grouped = groupedTopics(groups);
  const defaultTopics = Object.fromEntries(Object.entries(topics).filter(([topic]) => !grouped.has(topic)));
  const groupReducers = {};
  if (!grouped.size) return { defaultTopics, defaultImports: imports, groupReducers };

  const { CHRONOLOG_RUNTIME_INFO, collectReducerModuleImports, ContentAddressedStore, MemoryBytesStore, seedStandardModules } =
    await import('@chronolog/peer-session/kernel');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const refs = await seedStandardModules(cas);
  const encoder = new TextEncoder();
  for (const [spec, source] of Object.entries(imports)) {
    refs[spec] = `cas:sha256-${await cas.put(encoder.encode(source), [], 'public')}`;
  }
  const graphTopics = Object.fromEntries(Object.entries(topics).map(([name, { module }]) => [name, { module }]));
  const config = { runtime: CHRONOLOG_RUNTIME_INFO.runtime, topics: graphTopics, imports: refs };
  const usedImports = async names => {
    const closure = await collectReducerModuleImports(config, names, cas, { wasmModule });
    return Object.fromEntries(Object.keys(closure.imports).filter(spec => Object.hasOwn(imports, spec)).map(spec => [spec, imports[spec]]));
  };

  const restricted = new Set();
  for (const group of Object.values(groups)) {
    const bindings = Object.fromEntries(group.topics.map(topic => [topic, topics[topic]]));
    const sources = await usedImports(group.topics);
    groupReducers[group.label] = { bindings, imports: sources };
    for (const spec of Object.keys(sources)) restricted.add(spec);
  }
  const shared = await usedImports(Object.keys(defaultTopics));
  const defaultImports = Object.fromEntries(Object.entries(imports).filter(([spec]) => !restricted.has(spec) || Object.hasOwn(shared, spec)));
  return { defaultTopics, defaultImports, groupReducers };
}
