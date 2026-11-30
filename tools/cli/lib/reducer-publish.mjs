// One way to publish reducer code and topic bindings from a CLI action, whether the session is
// opened in-process or attached to the running agent program.
//
// The agent program attaches terminals with the narrow capabilities every attachment policy
// already has (`commands`). Seeding a reducer's public CAS node used to go through
// `session.mergeFacts`, which needs the much broader `replication` capability (it can merge
// arbitrary signed operations and every CAS node). The owner's `updateReducers` and
// `installPackage` seed the exact reducer bytes and submit the `$reducers` operation in the
// same call, under `commands`, so no attachment needs replication to evolve a page.

/** True when `installPackage` can express every binding itself: it points a topic at the package alias. */
const expressibleByPackage = (specifier, topics) => Object.values(topics).every(binding =>
  binding?.module === specifier && binding.closedImports !== true &&
  Object.keys(binding).every(key => ['module', 'export', 'config'].includes(key)));

/**
 * Publish reducer sources and/or one packed `chronolog-pkg/v1` and bind topics, as `$reducers` operations.
 *
 * - `sources`: `{ specifier: ES Module source text }`, pinned in public CAS by the owner.
 * - `pkg`: `{ specifier, ref, casNodes }` for a package built by `@chronolog/pack`.
 * - `topics`: `{ topic: binding }`, merged into `$reducers.topics`.
 *
 * Returns the operation that carries `operationId` (the last when the package must be seeded
 * first because a binding needs `closedImports` or a module other than the package alias; the
 * seeding operation is then `<operationId>-package`, so a retry reuses both identities).
 */
export async function publishReducers(session, { sources = {}, pkg, topics = {}, operationId, authorTimestampMs } = {}) {
  const identity = (id = operationId) => ({ ...(id ? { operationId: id } : {}), ...(authorTimestampMs === undefined ? {} : { authorTimestampMs }) });
  const hasTopics = Object.keys(topics).length > 0;
  if (!pkg) {
    return session.updateReducers({ imports: sources, ...(hasTopics ? { topics } : {}), ...identity() });
  }
  if (Object.keys(sources).length) throw Error('Publish ES Module sources and a packed package in separate calls.');
  const { specifier, ref, casNodes } = pkg;
  const together = !hasTopics || expressibleByPackage(specifier, topics);
  const installed = await session.installPackage({ ref, casNodes }, {
    alias: specifier,
    ...(together && hasTopics ? { topics: Object.fromEntries(Object.entries(topics).map(([topic, { export: exportName, config }]) =>
      [topic, { ...(exportName === undefined ? {} : { export: exportName }), ...(config === undefined ? {} : { config }) }])) } : {}),
    ...identity(together || !operationId ? operationId : `${operationId}-package`),
  });
  if (together) return installed.operation;
  return session.updateReducers({ topics, ...identity() });
}
