import { describeApplication } from '@chronolog/peer-session';
import { interfaceOf } from '@tendriller/core/log-page';

// A phase of this work, for the bench's trace (scripts/bench/trace-preload.mjs): `run()` as it is
// when no tracer is installed (every normal run, browsers included), else timed and nested by it.
/**
 * @template T
 * @param {string} name
 * @param {() => T} run
 * @returns {T}
 */
const traceSpan = (name, run) => {
  const tracer = /** @type {{ [key: symbol]: { span<R>(name: string, run: () => R): R } | undefined }} */ (/** @type {unknown} */ (globalThis))[Symbol.for('tendriller.trace')];
  return tracer ? tracer.span(name, run) : run();
};

/**
 * State the page's application definition (its commands and queries) to the host for hosted MCP
 * (`/log/definition`, needs the agent's `host:manage` scope). The page log itself (its genesis,
 * key groups and topic bindings) is created when the agent first opens it (`initializePageData`).
 * @param {import('../local.mjs').PageContext} context
 * @param {{ definition?: Parameters<typeof describeApplication>[0] }} [options]
 */
export async function prepareHost(context, { definition } = {}) {
  const configuration = {
    publisherKeys: [context.signer.publicKey],
    tools: describeApplication(/** @type {Parameters<typeof describeApplication>[0]} */ (definition)), // it refuses a missing one
  };
  const previous = /** @type {object} */ (await context.readPrivate('host-configuration.json', true) ?? {});
  if (Object.keys(previous).length && JSON.stringify(previous) !== JSON.stringify(configuration)) {
    throw Error('Retained preparation differs. Preserve the original workspace signer and application description.');
  }
  await context.savePrivate('host-configuration.json', configuration);
  await traceSpan('init:definition', () => context.host.request('/log/definition', { method: 'PUT', body: { definition: interfaceOf(definition) }, ...(context.signal ? { signal: context.signal } : {}) }));
  await context.savePrivate('prepared.json', { applicationId: context.page.applicationId, publisherKey: context.signer.publicKey });
  return { prepared: true, page_url: context.page.pageUrl };
}
