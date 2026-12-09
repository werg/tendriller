// One way to publish reducer code and topic bindings from a CLI action, whether the session is
// opened in-process or attached to the running agent program: the page owner's `log.bind`
// extension. It stores the module sources (and packed packages) as content on the page's log and
// binds topics to them by content address in one call, under the attachment's `commands`
// capability; the log checks `can(bind)` (an admin of the page) whoever asks.
//
// A page log's topics are fixed when the log is created: binding can point an existing topic at a
// new module, never add a topic (`PAGE_LOG_TOPIC_UNKNOWN`).

const ownerUnreachable = () => Object.assign(Error('Publishing reducers needs the page owner (tendril agent run).'), { code: 'OWNER_UNREACHABLE' });

/** The log's bindings as the owner serves them (`log.bindings`): `{ domains, topics, sealed }`. */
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
 * the binding; a refusal rejects with the log's code (`LOG_BIND_DENIED`, `LOG_BIND_INVALID`,
 * `PAGE_LOG_TOPIC_UNKNOWN`).
 */
export async function publishReducers(session, { sources = {}, pkg, topics = {} } = {}) {
  if (typeof session.extensions?.call !== 'function') throw ownerUnreachable();
  const packages = pkg ? [{ specifier: pkg.specifier, ref: pkg.ref, nodes: (pkg.casNodes ?? pkg.nodes ?? []).map(n => ({ hash: n.hash, bytes: n.bytes })) }] : [];
  const bindings = Object.fromEntries(Object.entries(topics).map(([topic, binding]) =>
    [topic, { module: binding.module, ...(binding.export ? { export: binding.export } : {}), ...(binding.initialState === undefined ? {} : { initialState: binding.initialState }) }]));
  return session.extensions.call('log.bind', [{ sources, packages, topics: bindings }]);
}

/**
 * Load one reducer module the way the page log's programs run it (QuickJS with the standard
 * library and `chronolog:sqlite`), without binding anything: a syntax error, a missing import or a
 * missing export fails here instead of on every later write. Resolves `{ ok: true }` or
 * `{ ok: false, code, error }`.
 */
export async function checkReducerModule({ specifier, source, exportName = 'default' }) {
  const { ContentAddressedStore, DEFAULT_PROGRAM_BUILTINS, MemoryBytesStore, QuickJsSandbox, createSqliteCasDriver, seedStandardModules } =
    await import('@chronolog/peer-session/log-service');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const imports = { ...(await seedStandardModules(cas)), [specifier]: `cas:sha256-${await cas.put(new TextEncoder().encode(source), [], 'public')}` };
  const sandbox = new QuickJsSandbox({ sqliteDriver: await createSqliteCasDriver() });
  let res;
  try {
    // `describe` is optional: a module that loads and lacks it reports only the missing method
    res = await sandbox.invoke({ imports, builtins: DEFAULT_PROGRAM_BUILTINS, moduleSpecifier: specifier, exportName, method: 'describe',
      logId: '00'.repeat(32), state: null, payload: null, topics: {}, executionState: null, publicOnly: true, cas, casPartition: 'public',
      readOnly: true, maxFuel: 10_000_000 });
  } catch (error) {
    return { ok: false, code: error?.code ?? 'vm:module_load_error', error: String(error?.message ?? error) };
  } finally { sandbox.dispose?.(); }
  if (res.ok || res.code === 'vm:missing_method:describe') return { ok: true };
  return { ok: false, code: res.code, error: res.detail ? `${res.code}: ${res.detail}` : res.code };
}
