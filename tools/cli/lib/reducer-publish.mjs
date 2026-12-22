// One way to publish reducer code and topic bindings from a CLI action, whether the session is
// opened in-process or attached to the running agent program: the page owner's `log.bind`
// extension. It stores the module sources (and packed packages) as content on the page's log and
// binds topics to them by content address in one call, under the attachment's `commands`
// capability; the log checks `can(bind)` (an admin of the page) whoever asks.
//
// Binding points an existing topic at a new module, or adds a topic: one the log does not have yet
// is bound into its default domain, and every device folds it from that binding on.

const ownerUnreachable = () => Object.assign(Error('Publishing reducers needs the page owner (tendril agent run).'), { code: 'OWNER_UNREACHABLE' });

/** The log's bindings as the owner serves them (`log.bindings`): `{ logId, domains, topics }`. */
export async function logBindings(session) {
  if (typeof session.extensions?.call !== 'function') throw ownerUnreachable();
  return session.extensions.call('log.bindings', []);
}

/** Every topic the page's log has, bound or not. */
export function logTopics(bindings) {
  return new Set((bindings?.domains ?? []).flatMap(domain => domain.topics ?? []));
}

/**
 * The log's bindings by specifier: the union of the imports every binding pins, and each topic's
 * `{ module, export }`. A binding names its module by content address; the specifier is the one
 * its own import map gives that address.
 */
export function liveReducerState(bindings) {
  const imports = {};
  const topics = {};
  for (const [topic, binding] of Object.entries(bindings?.topics ?? {})) {
    Object.assign(imports, binding.imports ?? {});
    const specifier = Object.entries(binding.imports ?? {}).find(([, ref]) => ref === binding.module)?.[0] ?? binding.module;
    topics[topic] = { module: specifier, ...(binding.export && binding.export !== 'default' ? { export: binding.export } : {}) };
  }
  return { imports, topics };
}

/**
 * Publish reducer sources and/or one packed `chronolog-pkg/v1` (`{ specifier, ref, casNodes }`) and
 * bind topics (`{ topic: { module, export? } }`). Resolves `{ bound, topics }` once the log took
 * the binding; a refusal rejects with the log's code (`LOG_BIND_DENIED`, `LOG_BIND_INVALID`).
 * @param {any} session
 * @param {{ sources?: Record<string, any>, pkg?: any, topics?: Record<string, any> }} [options]
 */
export async function publishReducers(session, { sources = {}, pkg, topics = {} } = {}) {
  if (typeof session.extensions?.call !== 'function') throw ownerUnreachable();
  const packages = pkg ? [{ specifier: pkg.specifier, ref: pkg.ref, nodes: (pkg.casNodes ?? pkg.nodes ?? []).map(n => ({ hash: n.hash, bytes: n.bytes })) }] : [];
  const bindings = Object.fromEntries(Object.entries(topics).map(([topic, binding]) =>
    [topic, { module: binding.module, ...(binding.config === undefined ? {} : { config: binding.config }), ...(binding.export ? { export: binding.export } : {}), ...(binding.initialState === undefined ? {} : { initialState: binding.initialState }) }]));
  return session.extensions.call('log.bind', [{ sources, packages, topics: bindings }]);
}

/**
 * One reducer module loads as the page log runs it (`@tendriller/core/source-tools`). Loaded on
 * use, like every core import of the CLI: an extracted tools archive has no node_modules.
 */
/** @param {Parameters<typeof import('@tendriller/core/source-tools').checkReducerModule>} args */
export const checkReducerModule = async (...args) => (await import('@tendriller/core/source-tools')).checkReducerModule(...args);
