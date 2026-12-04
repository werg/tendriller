import { pagePublicationBinding } from '@tendriller/core/publication';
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
 * Publish reducer sources and/or one packed `chronolog-pkg/v1` and bind topics.
 *
 * On private logs (`privateLog: true`), application reducers default to the encrypted
 * `chronolog.reducers.<group>` partition so topic names, schemas, and code stay off public
 * `$reducers` and `control_cas`. Control topics (`$*`), standard `chronolog/*` overrides, topics
 * already bound in public `$reducers`, or explicit `visibility: 'public'` use public `$reducers`.
 */
export async function publishReducers(session, { sources = {}, pkg, topics = {}, group = 'default', visibility, operationId, authorTimestampMs } = {}) {
  const identity = (id = operationId) => ({ ...(id ? { operationId: id } : {}), ...(authorTimestampMs === undefined ? {} : { authorTimestampMs }) });
  const pubReducers = await Promise.resolve(session.topic?.('$reducers'));
  // Install the host's route policy atomically with a standard module upgrade on older pages.
  if (topics.$publications || Object.hasOwn(sources, 'chronolog/publications') || pkg?.specifier === 'chronolog/publications') {
    const current = topics.$publications ?? pubReducers?.topics?.$publications;
    if (current) {
      const updated = pagePublicationBinding(current);
      if (updated !== current) topics = { ...topics, $publications: updated };
    }
  }
  const hasTopics = Object.keys(topics).length > 0;
  const hasControlOrStd = Object.keys(topics).some(t => t.startsWith('$') || Boolean(pubReducers?.topics?.[t]))
    || Object.keys(sources).some(s => s.startsWith('chronolog/'))
    || Boolean(pkg?.specifier?.startsWith('chronolog/'));
  const isPrivateLog = Boolean(session.genesis?.privateLog ?? (await Promise.resolve(session.topic?.('$keys')))?.groups?.default);
  const usePrivate = visibility === 'private'
    ? true
    : visibility === 'public'
      ? false
      : (isPrivateLog && !hasControlOrStd && typeof session.updatePrivateReducers === 'function');

  if (usePrivate) {
    if (!pkg) {
      return session.updatePrivateReducers({ group, imports: sources, ...(hasTopics ? { topics } : {}), ...identity() });
    }
    if (Object.keys(sources).length) throw Error('Publish ES Module sources and a packed package in separate calls.');
    const { specifier, ref, casNodes } = pkg;
    const encodedNodes = (casNodes ?? []).map(n => ({
      hash: n.hash,
      bytes: Buffer.from(n.bytes).toString('base64'),
    }));
    return session.updatePrivateReducers({
      group,
      imports: { [specifier]: ref },
      ...(hasTopics ? { topics } : {}),
      ...(encodedNodes.length ? { casNodes: encodedNodes } : {}),
      ...identity(),
    });
  }

  if (!pkg) {
    return session.updateReducers({ imports: sources, ...(hasTopics ? { topics } : {}), ...identity() });
  }
  if (Object.keys(sources).length) throw Error('Publish ES Module sources and a packed package in separate calls.');
  const { specifier, ref, casNodes } = pkg;
  const together = !hasTopics || expressibleByPackage(specifier, topics);
  if (!together && specifier === 'chronolog/publications' && pubReducers?.topics?.$publications) {
    // A package can bind only its own exports. Protect an existing overlay before replacing
    // the standard module it imports when the requested bindings require a second operation.
    const current = pubReducers.topics.$publications;
    const protectedBinding = pagePublicationBinding(current);
    if (protectedBinding !== current) {
      const policy = await session.updateReducers({
        topics: { $publications: protectedBinding }, ...identity(operationId && `${operationId}-routes`),
      });
      if ((await policy.materialized()).outcome !== 'accepted') return policy;
    }
  }
  const installed = await session.installPackage({ ref, casNodes }, {
    alias: specifier,
    ...(together && hasTopics ? { topics: Object.fromEntries(Object.entries(topics).map(([topic, { export: exportName, config }]) =>
      [topic, { ...(exportName === undefined ? {} : { export: exportName }), ...(config === undefined ? {} : { config }) }])) } : {}),
    ...identity(together || !operationId ? operationId : `${operationId}-package`),
  });
  if (together) return installed.operation;
  return session.updateReducers({ topics, ...identity() });
}
